#!/usr/bin/env python3
"""SpinWave dual-write hook for the Pearls daily rebuild (MC task 660).

Runs AFTER Lucas ingest writes/validates the dated snapshot dir:
  1. python3 scripts/pearls-ingest.py  (regenerates /tmp/pearls_ingest.sql
     from ALL dated snapshot dirs; idempotent upserts on
     (snapshot_date) and (snapshot_date, event_id))
  2. wrangler d1 execute SPINWAVE_DB --remote --file /tmp/pearls_ingest.sql

FAIL-OPEN BY CONSTRUCTION: any SpinWave-side failure (no credential,
ingest error, wrangler error, timeout) is logged and the script exits 0.
The canonical rebuild (dated-dir JSON files) must NEVER fail because of
this step. The dated dirs are only ever READ, never modified.

Auth follows the established workspace pattern (see
custom.legacy-cloudflare/bin/pages_wrangler_deploy.py): fetch only the
hsurr: surrogate for custom.cloudflare and hand it to wrangler through
the environment. The egress layer swaps it for the real credential.
The surrogate value is never printed.

Usage:
    dual-write-spinwave.py [--check] [--log PATH]
    --check  read-only: SELECT the latest snapshot row via wrangler
             (diagnostic; may exit non-zero). Default mode is the
             fail-open dual-write (always exits 0 on operational failure).
    --log    append a one-line JSON record per run (default:
             ~/workspace/goals/glenride-weekly-drug-shortage-digest/
             hidden_files/dual-write-spinwave.log)

Pilot delivery #1 target was Dec 7, 2026 (slipped; first live run Dec 8).
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import subprocess
import sys

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import dynamic_credential_entry  # noqa: E402

HOME = os.path.expanduser("~")
REPO = os.path.join(HOME, "workspace", "repos", "spinwavetoken")
INGEST = os.path.join(REPO, "scripts", "pearls-ingest.py")
SQL_OUT = "/tmp/pearls_ingest.sql"
# SPINWAVE_DB is the D1 binding name on the spinwave Pages project; the
# underlying database is spinwave-waitlist. wrangler accepts the binding
# as the positional ("The name or binding of the DB").
DATABASE = "SPINWAVE_DB"
# Minimal config defining the SPINWAVE_DB binding (NOT auto-loaded:
# the file is deliberately not named wrangler.toml, so the spinwave
# Pages deploy is unaffected; it is only ever passed via --config).
D1_CONFIG = os.path.join(REPO, "scripts", "d1.wrangler.toml")
WRANGLER_BIN = os.path.join(HOME, "workspace", ".npm-global", "bin")
DEFAULT_LOG = os.path.join(
    HOME, "workspace", "goals", "glenride-weekly-drug-shortage-digest",
    "hidden_files", "dual-write-spinwave.log",
)


def log_record(path: str, record: dict) -> None:
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "a") as f:
            f.write(json.dumps(record) + "\n")
    except Exception as e:  # logging must never fail the hook
        print("SPINWAVE-DUAL-WRITE-LOG-FAIL %s" % e)


def get_surrogate() -> str | None:
    try:
        entry = dynamic_credential_entry("custom.cloudflare")
        surrogate = str(entry["surrogate"]).strip()
        return surrogate if surrogate.startswith("hsurr:") else None
    except Exception:
        return None


def run_wrangler(args: list[str], surrogate: str, timeout: int) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env["CLOUDFLARE_API_TOKEN"] = surrogate
    env["PATH"] = WRANGLER_BIN + os.pathsep + env.get("PATH", "")
    return subprocess.run(
        ["wrangler"] + args, env=env, capture_output=True, text=True,
        timeout=timeout, cwd=REPO,
    )


def redact(text: str, surrogate: str | None) -> str:
    if surrogate and surrogate in text:
        return text.replace(surrogate, "[redacted-surrogate]")
    return text


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true",
                    help="read-only: SELECT latest snapshot row via wrangler")
    ap.add_argument("--log", default=DEFAULT_LOG,
                    help="append one JSON record per run")
    args = ap.parse_args()
    started = datetime.datetime.now(datetime.timezone.utc).isoformat()
    surrogate = get_surrogate()

    if args.check:
        # Diagnostic only: not part of the rebuild, may exit non-zero.
        if not surrogate:
            print(json.dumps({"ok": False, "error": "no surrogate returned"}))
            return 2
        try:
            proc = run_wrangler(
                ["d1", "execute", DATABASE, "--remote", "--json",
                 "--config", D1_CONFIG,
                 "--command",
                 "SELECT snapshot_date, event_count, presentation_count "
                 "FROM pearls_snapshots ORDER BY snapshot_date DESC LIMIT 1"],
                surrogate, timeout=120,
            )
        except Exception as e:
            print(json.dumps({"ok": False, "error": "wrangler failed: %s" % e}))
            return 1
        out = redact((proc.stdout or "") + (proc.stderr or ""), surrogate)
        print(out[-2000:])
        return 0 if proc.returncode == 0 else 1

    record: dict = {"started_utc": started, "database": DATABASE}
    if not surrogate:
        record.update({"ok": False, "error": "no surrogate returned",
                       "note": "fail-open: canonical rebuild unaffected"})
        log_record(args.log, record)
        print("SPINWAVE-DUAL-WRITE-SKIPPED no-surrogate (fail-open, rebuild unaffected)")
        return 0

    # Step 1: regenerate the ingest SQL (reads dated dirs only).
    try:
        ingest = subprocess.run(
            [sys.executable, INGEST], capture_output=True, text=True,
            timeout=120, cwd=REPO,
        )
        record["ingest_returncode"] = ingest.returncode
        record["ingest_stdout_tail"] = (ingest.stdout or "")[-800:]
        record["ingest_stderr_tail"] = (ingest.stderr or "")[-800:]
        if ingest.returncode != 0 or not os.path.exists(SQL_OUT):
            record.update({"ok": False, "error": "pearls-ingest.py failed",
                           "note": "fail-open: canonical rebuild unaffected"})
            log_record(args.log, record)
            print("SPINWAVE-DUAL-WRITE-SKIPPED ingest-failed (fail-open, rebuild unaffected)")
            return 0
        record["sql_bytes"] = os.path.getsize(SQL_OUT)
    except Exception as e:
        record.update({"ok": False, "error": "ingest exception: %s" % e,
                       "note": "fail-open: canonical rebuild unaffected"})
        log_record(args.log, record)
        print("SPINWAVE-DUAL-WRITE-SKIPPED ingest-exception (fail-open, rebuild unaffected)")
        return 0

    # Step 2: execute against SPINWAVE_DB (remote).
    try:
        proc = run_wrangler(
            ["d1", "execute", DATABASE, "--remote", "--config", D1_CONFIG,
             "--file", SQL_OUT],
            surrogate, timeout=300,
        )
    except Exception as e:
        record.update({"ok": False, "error": "wrangler exception: %s" % e,
                       "note": "fail-open: canonical rebuild unaffected"})
        log_record(args.log, record)
        print("SPINWAVE-DUAL-WRITE-SKIPPED wrangler-exception (fail-open, rebuild unaffected)")
        return 0
    out = redact((proc.stdout or "") + (proc.stderr or ""), surrogate)
    record["wrangler_returncode"] = proc.returncode
    record["wrangler_output_tail"] = out[-1500:]
    if proc.returncode != 0:
        record.update({"ok": False, "error": "wrangler d1 execute failed",
                       "note": "fail-open: canonical rebuild unaffected; "
                               "next rebuild retries"})
        log_record(args.log, record)
        print("SPINWAVE-DUAL-WRITE-SKIPPED wrangler-failed (fail-open, rebuild unaffected; next run retries)")
        return 0

    record.update({"ok": True, "note": "dual-write applied; verify live "
                   "GET /api/pearls/snapshot?date=latest"})
    log_record(args.log, record)
    print("SPINWAVE-DUAL-WRITE-OK sql_bytes=%s" % record.get("sql_bytes"))
    print(out[-1500:])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Generate idempotent SQL to copy all Pearls snapshot dirs into SpinWave D1.

Copies only — source JSON dirs are never modified. Upserts on
(snapshot_date) and (snapshot_date, event_id) so re-runs are safe.
"""
import hashlib
import json
import os
import time

SNAP_ROOT = "/home/hatch/workspace/goals/glenride-weekly-drug-shortage-digest/files/snapshots"
OUT = "/tmp/pearls_ingest.sql"

SCHEMA = """
CREATE TABLE IF NOT EXISTS pearls_snapshots (
  snapshot_date TEXT PRIMARY KEY,
  asset_id TEXT,
  sources_json TEXT NOT NULL,
  notes TEXT,
  event_count INTEGER,
  presentation_count INTEGER,
  content_hash TEXT NOT NULL,
  witness_attestation_id TEXT,
  zenodo_doi TEXT,
  anchor_tx TEXT,
  ingested_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pearls_events (
  snapshot_date TEXT NOT NULL,
  event_id TEXT NOT NULL,
  generic_name TEXT NOT NULL,
  rxcui TEXT,
  ndc_json TEXT,
  dosage_form TEXT,
  therapeutic_category_json TEXT,
  status TEXT NOT NULL,
  presentation_statuses_json TEXT,
  presentation_count INTEGER,
  first_posted_date TEXT,
  last_update_date TEXT,
  resolved_date TEXT,
  shortage_reason TEXT,
  sole_source_stated INTEGER,
  confidence TEXT,
  source_id TEXT,
  source_url TEXT,
  record_hash TEXT NOT NULL,
  PRIMARY KEY (snapshot_date, event_id)
);
CREATE INDEX IF NOT EXISTS pearls_events_by_name ON pearls_events (generic_name);
CREATE INDEX IF NOT EXISTS pearls_events_by_rxcui ON pearls_events (rxcui);
"""


def q(v):
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, (int, float)):
        return str(v)
    return "'" + str(v).replace("'", "''") + "'"


def canon(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sha(s):
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def main():
    dirs = sorted(d for d in os.listdir(SNAP_ROOT) if len(d) == 10 and d[4] == "-")
    now = int(time.time())
    lines = [SCHEMA]
    summary = {}
    for d in dirs:
        w = json.load(open(os.path.join(SNAP_ROOT, d, "weekly_snapshot.json")))
        e = json.load(open(os.path.join(SNAP_ROOT, d, "shortage_events.json")))
        events = e if isinstance(e, list) else e.get("events", [])
        sdate = w.get("snapshot_date") or d
        pres = None
        for s in w.get("sources", []):
            if s.get("presentation_count") is not None:
                pres = s["presentation_count"]
        content_hash = sha(canon({"weekly_snapshot": w, "events": events}))
        lines.append(
            "INSERT INTO pearls_snapshots (snapshot_date, asset_id, sources_json, notes, event_count, presentation_count, content_hash, witness_attestation_id, zenodo_doi, anchor_tx, ingested_at) VALUES (%s) "
            "ON CONFLICT(snapshot_date) DO UPDATE SET asset_id=excluded.asset_id, sources_json=excluded.sources_json, notes=excluded.notes, event_count=excluded.event_count, presentation_count=excluded.presentation_count, content_hash=excluded.content_hash, ingested_at=excluded.ingested_at;"
            % ", ".join([
                q(sdate), q(w.get("asset_id")), q(canon(w.get("sources", []))),
                q(w.get("notes")), q(len(events)), q(pres), q(content_hash),
                "NULL", "NULL", "NULL", q(now),
            ])
        )
        for ev in events:
            rh = sha(canon(ev))
            lines.append(
                "INSERT INTO pearls_events (snapshot_date, event_id, generic_name, rxcui, ndc_json, dosage_form, therapeutic_category_json, status, presentation_statuses_json, presentation_count, first_posted_date, last_update_date, resolved_date, shortage_reason, sole_source_stated, confidence, source_id, source_url, record_hash) VALUES (%s) "
                "ON CONFLICT(snapshot_date, event_id) DO UPDATE SET generic_name=excluded.generic_name, rxcui=excluded.rxcui, dosage_form=excluded.dosage_form, therapeutic_category_json=excluded.therapeutic_category_json, status=excluded.status, presentation_statuses_json=excluded.presentation_statuses_json, presentation_count=excluded.presentation_count, first_posted_date=excluded.first_posted_date, last_update_date=excluded.last_update_date, resolved_date=excluded.resolved_date, shortage_reason=excluded.shortage_reason, sole_source_stated=excluded.sole_source_stated, confidence=excluded.confidence, source_id=excluded.source_id, source_url=excluded.source_url, record_hash=excluded.record_hash;"
                % ", ".join([
                    q(sdate), q(ev.get("event_id")), q(ev.get("generic_name")),
                    q(ev.get("rxcui")), "NULL", q(ev.get("dosage_form")),
                    q(canon(ev.get("therapeutic_category")) if ev.get("therapeutic_category") is not None else None),
                    q(ev.get("status")),
                    q(canon(ev.get("presentation_statuses")) if ev.get("presentation_statuses") is not None else None),
                    q(ev.get("presentation_count")), q(ev.get("first_posted_date")),
                    q(ev.get("last_update_date")), q(ev.get("resolved_date")),
                    q(ev.get("shortage_reason")), q(ev.get("sole_source_stated")),
                    q(ev.get("confidence")), q(ev.get("source_id")),
                    q(ev.get("source_url")), q(rh),
                ])
            )
        summary[sdate] = {"events": len(events), "content_hash": content_hash, "presentation_count": pres}
    with open(OUT, "w") as f:
        f.write("\n".join(lines))
    print(json.dumps(summary, indent=1))
    print("statements:", len(lines), "bytes:", os.path.getsize(OUT))


if __name__ == "__main__":
    main()

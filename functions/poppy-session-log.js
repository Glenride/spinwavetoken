/**
 * SpinWave Poppy Stage 1 — Session presence logging (2026-12-01).
 *
 * Stage 1 uses NO Session claims: every Poppy response is the same
 * for every caller, so nothing here verifies the Session JWT and
 * nothing here attributes a request to a Personal Agent, User, or
 * Session (Poppy §5.3 forbids using unverified claims that way).
 *
 * What this does: when a request on the canonical Company host
 * (spinwave.tech) carries a Poppy-Session header, record that a
 * Session-bearing request happened — path, method, Poppy-Version,
 * a SHA-256 hash of the unverified `sid` claim (for counting
 * distinct Sessions), and a truncated User-Agent — in D1 table
 * `poppy_sessions`. The raw JWT is never stored or logged; `iss`
 * and `sub` are never read. Logging is fail-open: any error is
 * swallowed and the response is never blocked or changed.
 */

const MAX_HEADER = 8192;
const MAX_UA = 200;

function b64urlDecode(segment) {
  const b64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** Unverified `sid` claim from a Session JWT, or null. Never throws. */
export function unverifiedSid(jwt) {
  try {
    if (typeof jwt !== "string" || !jwt || jwt.length > MAX_HEADER) return null;
    const parts = jwt.split(".");
    if (parts.length !== 3) return null;
    const payload = JSON.parse(b64urlDecode(parts[1]));
    const sid = payload && typeof payload.sid === "string" ? payload.sid : null;
    if (!sid || sid.length > 200) return null;
    return sid;
  } catch {
    return null;
  }
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Log one Session-bearing request. Returns a promise that never
 * rejects. Callers pass it to context.waitUntil when available.
 */
export async function logPoppySession(context, url) {
  try {
    const { request, env } = context;
    const jwt = request.headers.get("Poppy-Session");
    if (!jwt) return;
    const sid = unverifiedSid(jwt);
    const sidHash = sid ? await sha256Hex(sid) : null;
    const row = {
      received_at: Date.now(),
      path: url.pathname.slice(0, 200),
      method: request.method.slice(0, 10),
      poppy_version: (request.headers.get("Poppy-Version") || "").slice(0, 20) || null,
      sid_hash: sidHash,
      user_agent: (request.headers.get("User-Agent") || "").slice(0, MAX_UA) || null,
    };
    // Structured console line for Workers logs. No JWT, no claims
    // beyond the hashed sid; safe to keep.
    console.log(JSON.stringify({ poppy_session: row }));
    if (!env || !env.SPINWAVE_DB) return;
    const db = env.SPINWAVE_DB;
    await db
      .prepare(
        "CREATE TABLE IF NOT EXISTS poppy_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, received_at INTEGER, path TEXT, method TEXT, poppy_version TEXT, sid_hash TEXT, user_agent TEXT)",
      )
      .run();
    await db
      .prepare(
        "INSERT INTO poppy_sessions (received_at, path, method, poppy_version, sid_hash, user_agent) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(row.received_at, row.path, row.method, row.poppy_version, row.sid_hash, row.user_agent)
      .run();
  } catch {
    // Fail-open by design: measurement never breaks the response.
  }
}

/**
 * Jackson Arc — audit trail read (M2).
 *
 * GET /api/twin-audit?recordId=<recordId> — public, read-only.
 * Returns the append-only audit entries for the record in chain order,
 * plus chainValid: the server recomputes every entry hash from the
 * stored fields and reports whether the hash chain is intact. A broken
 * chain is reported, never hidden.
 */

const GENESIS_HASH = '0'.repeat(64);

function json(body, status) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function sha256Hex(text) {
  const data = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(data)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function onRequestGet({ request, env }) {
  if (!env.SPINWAVE_DB) return json({ error: 'not_configured' }, 500);
  const db = env.SPINWAVE_DB;
  const url = new URL(request.url);
  const recordId = url.searchParams.get('recordId') || '';
  if (!recordId) return json({ error: 'bad_request', message: 'recordId required' }, 400);
  const record = await db.prepare('SELECT record_id FROM twin_records WHERE record_id = ?').bind(recordId).first().catch(() => null);
  if (!record) return json({ error: 'not_found' }, 404);
  const rows = (await db.prepare('SELECT id, transition_id, record_id, transition, from_state, to_state, proposer, approver, approval_basis, decision, timestamp, evidence_hash, prior_hash, entry_hash, detail FROM twin_audit WHERE record_id = ? ORDER BY id ASC').bind(recordId).all()).results || [];
  let prior = GENESIS_HASH;
  let chainValid = true;
  let firstBadId = null;
  const entries = [];
  for (const r of rows) {
    const preimage = [prior, r.transition_id, r.record_id, r.transition, r.from_state || '', r.to_state || '', r.approver, String(r.timestamp), r.evidence_hash || ''].join('|');
    const expected = await sha256Hex(preimage);
    const ok = expected === r.entry_hash && r.prior_hash === prior;
    if (!ok && chainValid) { chainValid = false; firstBadId = r.id; }
    entries.push({
      id: r.id,
      transitionId: r.transition_id,
      transition: r.transition,
      fromState: r.from_state,
      toState: r.to_state,
      proposer: r.proposer,
      approver: r.approver,
      approvalBasis: r.approval_basis,
      decision: r.decision,
      timestamp: r.timestamp,
      evidenceHash: r.evidence_hash,
      priorHash: r.prior_hash,
      entryHash: r.entry_hash,
      detail: r.detail,
      hashOk: ok,
    });
    prior = r.entry_hash;
  }
  return json({ recordId, entries, chainValid, firstBadId, headHash: prior }, 200);
}

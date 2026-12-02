/**
 * Jackson Arc — Layer 1 record-entry interface (M2).
 *
 * GET  /api/twin-records?id=<recordId> — public, read-only. Returns the
 *      record entry with all six fields (recordId, claim, evidence,
 *      verifier, timestamp, state, twinRefs) or 404 not_found.
 * GET  /api/twin-records?domain=<domain>&limit=<n> — public list, newest first.
 * POST /api/twin-records — operator only (Bearer JACKSON_ARC_OPERATOR_TOKEN).
 *      Actions: create, appendEvidence, transition (attest/mint/license/
 *      transfer/burn/reinstate), restore, retire. Every action writes an
 *      append-only, hash-chained audit entry; a transition with no
 *      approval basis is refused. SUSPENDED records accept only restore;
 *      RETIRED records accept nothing.
 *
 * Record ids: twin:<domain>:<source-id>:<seq> (spec section 4.1).
 * Approval: the caller supplies approver + approvalBasis on every
 * state-changing action; the server records them verbatim and never
 * invents them. For the $0 proof the basis is D'Vaughn House's Nov 15,
 * 2026 blanket approval, cited in full by the caller.
 * Tables are created lazily (same pattern as functions/api/records.js).
 */

const DOMAINS = ['research', 'drug'];
const STATES = ['DRAFT', 'ATTESTED', 'MINTED', 'LICENSED', 'BURNED', 'REINSTATED', 'SUSPENDED', 'RETIRED'];
const GENESIS_HASH = '0'.repeat(64);

// Allowed resting-state transitions. TRANSFER is a same-state transition
// (MINTED->MINTED, LICENSED->LICENSED) handled as its own branch.
const TRANSITIONS = {
  DRAFT: ['ATTESTED', 'RETIRED'],
  ATTESTED: ['MINTED', 'RETIRED'],
  MINTED: ['LICENSED', 'BURNED', 'RETIRED'],
  LICENSED: ['BURNED', 'RETIRED'],
  BURNED: ['REINSTATED', 'RETIRED'],
  REINSTATED: ['MINTED', 'RETIRED'],
  SUSPENDED: [],
  RETIRED: [],
};

function json(body, status) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function safeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function requireOperator(request, env) {
  const token = env.JACKSON_ARC_OPERATOR_TOKEN;
  if (!token) return false;
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return false;
  return safeEqual(auth.slice(7), token);
}

async function sha256Hex(text) {
  const data = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(data)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function ensureTables(db) {
  await db.prepare(
    'CREATE TABLE IF NOT EXISTS twin_records (record_id TEXT PRIMARY KEY, domain TEXT NOT NULL, source_id TEXT NOT NULL, seq INTEGER NOT NULL, claim TEXT NOT NULL, evidence TEXT NOT NULL, verifier TEXT NOT NULL, state TEXT NOT NULL, prior_state TEXT, twin_refs TEXT NOT NULL DEFAULT \'[]\', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
  ).run();
  await db.prepare(
    'CREATE TABLE IF NOT EXISTS twin_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, transition_id TEXT NOT NULL, record_id TEXT NOT NULL, transition TEXT NOT NULL, from_state TEXT, to_state TEXT, proposer TEXT NOT NULL, approver TEXT NOT NULL, approval_basis TEXT NOT NULL, decision TEXT NOT NULL, timestamp INTEGER NOT NULL, evidence_hash TEXT, prior_hash TEXT NOT NULL, entry_hash TEXT NOT NULL, detail TEXT)',
  ).run();
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_twin_audit_record ON twin_audit(record_id, id)').run();
}

function parseJsonField(text, fallback) {
  try { return JSON.parse(text || ''); } catch { return fallback; }
}

function publicRecord(row) {
  return {
    recordId: row.record_id,
    domain: row.domain,
    sourceId: row.source_id,
    seq: row.seq,
    claim: row.claim,
    evidence: parseJsonField(row.evidence, []),
    verifier: row.verifier,
    timestamp: row.created_at,
    updatedAt: row.updated_at,
    state: row.state,
    priorState: row.prior_state || null,
    twinRefs: parseJsonField(row.twin_refs, []),
  };
}

async function appendAudit(db, entry) {
  const last = await db.prepare('SELECT entry_hash FROM twin_audit WHERE record_id = ? ORDER BY id DESC LIMIT 1').bind(entry.recordId).first();
  const priorHash = last ? last.entry_hash : GENESIS_HASH;
  const transitionId = 'tr-' + crypto.randomUUID();
  const evidenceHash = entry.evidenceHash || '';
  const preimage = [priorHash, transitionId, entry.recordId, entry.transition, entry.fromState || '', entry.toState || '', entry.approver, String(entry.timestamp), evidenceHash].join('|');
  const entryHash = await sha256Hex(preimage);
  await db.prepare(
    'INSERT INTO twin_audit (transition_id, record_id, transition, from_state, to_state, proposer, approver, approval_basis, decision, timestamp, evidence_hash, prior_hash, entry_hash, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(transitionId, entry.recordId, entry.transition, entry.fromState || null, entry.toState || null, entry.proposer, entry.approver, entry.approvalBasis, entry.decision || 'approved', entry.timestamp, evidenceHash || null, priorHash, entryHash, entry.detail || null).run();
  return { transitionId, entryHash };
}

function validSourceId(s) {
  return typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(s) && s.length <= 128;
}

function validTwinRef(r) {
  return r && typeof r === 'object' && Number.isInteger(r.chainId) && typeof r.contract === 'string' &&
    /^0x[0-9a-fA-F]{40}$/.test(r.contract) && typeof r.recordHash === 'string' &&
    /^0x[0-9a-fA-F]{64}$/.test(r.recordHash) && typeof r.holder === 'string' &&
    /^0x[0-9a-fA-F]{40}$/.test(r.holder) && typeof r.state === 'string';
}

export async function onRequestGet({ request, env }) {
  if (!env.SPINWAVE_DB) return json({ error: 'not_configured' }, 500);
  const db = env.SPINWAVE_DB;
  await ensureTables(db);
  const url = new URL(request.url);
  const id = url.searchParams.get('id') || '';
  if (id) {
    const row = await db.prepare('SELECT * FROM twin_records WHERE record_id = ?').bind(id).first();
    if (!row) return json({ error: 'not_found' }, 404);
    return json({ record: publicRecord(row) }, 200);
  }
  const domain = url.searchParams.get('domain') || '';
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '20', 10) || 20, 1), 100);
  let rows;
  if (domain) {
    if (!DOMAINS.includes(domain)) return json({ error: 'bad_request', message: 'unknown domain' }, 400);
    rows = (await db.prepare('SELECT * FROM twin_records WHERE domain = ? ORDER BY created_at DESC, seq DESC LIMIT ?').bind(domain, limit).all()).results || [];
  } else {
    rows = (await db.prepare('SELECT * FROM twin_records ORDER BY created_at DESC, seq DESC LIMIT ?').bind(limit).all()).results || [];
  }
  return json({ records: rows.map(publicRecord) }, 200);
}

export async function onRequestPost({ request, env }) {
  if (!env.SPINWAVE_DB) return json({ error: 'not_configured' }, 500);
  if (!env.JACKSON_ARC_OPERATOR_TOKEN) return json({ error: 'operator_not_configured' }, 503);
  if (!requireOperator(request, env)) return json({ error: 'unauthorized' }, 401);
  const db = env.SPINWAVE_DB;
  await ensureTables(db);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return json({ error: 'bad_request' }, 400);
  const action = body.action || '';
  const now = Math.floor(Date.now() / 1000);
  const approver = typeof body.approver === 'string' ? body.approver.trim() : '';
  const approvalBasis = typeof body.approvalBasis === 'string' ? body.approvalBasis.trim() : '';
  const proposer = typeof body.proposer === 'string' && body.proposer.trim() ? body.proposer.trim() : 'jackson-arc-operator';

  if (action === 'create') {
    const domain = body.domain, sourceId = body.sourceId, claim = body.claim, verifier = body.verifier;
    if (!DOMAINS.includes(domain)) return json({ error: 'bad_request', message: 'domain must be research or drug' }, 400);
    if (!validSourceId(sourceId)) return json({ error: 'bad_request', message: 'invalid sourceId' }, 400);
    if (typeof claim !== 'string' || !claim.trim()) return json({ error: 'bad_request', message: 'claim required' }, 400);
    if (typeof verifier !== 'string' || !verifier.trim()) return json({ error: 'bad_request', message: 'verifier required, never anonymous' }, 400);
    if (!Array.isArray(body.evidence)) return json({ error: 'bad_request', message: 'evidence must be an array' }, 400);
    if (!approver || !approvalBasis) return json({ error: 'bad_request', message: 'approver and approvalBasis required' }, 400);
    const maxRow = await db.prepare('SELECT MAX(seq) AS m FROM twin_records WHERE domain = ? AND source_id = ?').bind(domain, sourceId).first();
    const seq = (maxRow && maxRow.m != null ? maxRow.m : 0) + 1;
    const recordId = `twin:${domain}:${sourceId}:${seq}`;
    const evidenceText = JSON.stringify(body.evidence);
    const evidenceHash = await sha256Hex(evidenceText);
    await db.prepare(
      'INSERT INTO twin_records (record_id, domain, source_id, seq, claim, evidence, verifier, state, prior_state, twin_refs, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, \'[]\', ?, ?)',
    ).bind(recordId, domain, sourceId, seq, claim.trim(), evidenceText, verifier.trim(), 'DRAFT', now, now).run();
    const audit = await appendAudit(db, { recordId, transition: 'CREATE', fromState: null, toState: 'DRAFT', proposer, approver, approvalBasis, timestamp: now, evidenceHash, detail: JSON.stringify({ domain, sourceId, seq }) });
    const row = await db.prepare('SELECT * FROM twin_records WHERE record_id = ?').bind(recordId).first();
    return json({ record: publicRecord(row), audit: audit }, 201);
  }

  const recordId = typeof body.recordId === 'string' ? body.recordId : '';
  if (!recordId) return json({ error: 'bad_request', message: 'recordId required' }, 400);
  const row = await db.prepare('SELECT * FROM twin_records WHERE record_id = ?').bind(recordId).first();
  if (!row) return json({ error: 'not_found' }, 404);
  if (!approver || !approvalBasis) return json({ error: 'bad_request', message: 'approver and approvalBasis required' }, 400);

  if (action === 'appendEvidence') {
    if (row.state === 'SUSPENDED') return json({ error: 'suspended', message: 'record is SUSPENDED; restore required first' }, 409);
    if (row.state === 'RETIRED') return json({ error: 'retired', message: 'record is RETIRED; terminal' }, 409);
    if (!Array.isArray(body.evidence) || body.evidence.length === 0) return json({ error: 'bad_request', message: 'evidence array required' }, 400);
    const merged = parseJsonField(row.evidence, []).concat(body.evidence);
    const evidenceText = JSON.stringify(merged);
    const evidenceHash = await sha256Hex(JSON.stringify(body.evidence));
    await db.prepare('UPDATE twin_records SET evidence = ?, updated_at = ? WHERE record_id = ?').bind(evidenceText, now, recordId).run();
    const audit = await appendAudit(db, { recordId, transition: 'APPEND_EVIDENCE', fromState: row.state, toState: row.state, proposer, approver, approvalBasis, timestamp: now, evidenceHash, detail: JSON.stringify({ added: body.evidence.length }) });
    const updated = await db.prepare('SELECT * FROM twin_records WHERE record_id = ?').bind(recordId).first();
    return json({ record: publicRecord(updated), audit }, 200);
  }

  if (action === 'restore') {
    if (row.state !== 'SUSPENDED') return json({ error: 'bad_request', message: 'restore applies only to SUSPENDED records' }, 400);
    if (!row.prior_state) return json({ error: 'bad_request', message: 'no prior state recorded' }, 400);
    if (typeof body.breakReport !== 'string' || !body.breakReport.trim()) return json({ error: 'bad_request', message: 'breakReport required for restore' }, 400);
    const evidenceHash = await sha256Hex(body.breakReport);
    await db.prepare('UPDATE twin_records SET state = ?, prior_state = NULL, updated_at = ? WHERE record_id = ?').bind(row.prior_state, now, recordId).run();
    const audit = await appendAudit(db, { recordId, transition: 'RESTORE', fromState: 'SUSPENDED', toState: row.prior_state, proposer, approver, approvalBasis, timestamp: now, evidenceHash, detail: JSON.stringify({ breakReport: body.breakReport.trim() }) });
    const updated = await db.prepare('SELECT * FROM twin_records WHERE record_id = ?').bind(recordId).first();
    return json({ record: publicRecord(updated), audit }, 200);
  }

  if (action === 'retire') {
    if (row.state === 'RETIRED') return json({ error: 'retired', message: 'record is already RETIRED' }, 409);
    // Spec section 3: SUSPENDED --(Human review)--> prior state | RETIRED.
    // Human-decided retirement from SUSPENDED is allowed; prior_state is
    // left untouched so the pre-suspension state stays on the record.
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!reason) return json({ error: 'bad_request', message: 'reason required' }, 400);
    await db.prepare('UPDATE twin_records SET state = ?, updated_at = ? WHERE record_id = ?').bind('RETIRED', now, recordId).run();
    const audit = await appendAudit(db, { recordId, transition: 'RETIRE', fromState: row.state, toState: 'RETIRED', proposer, approver, approvalBasis, timestamp: now, evidenceHash: await sha256Hex(reason), detail: JSON.stringify({ reason }) });
    const updated = await db.prepare('SELECT * FROM twin_records WHERE record_id = ?').bind(recordId).first();
    return json({ record: publicRecord(updated), audit }, 200);
  }

  if (action === 'transition') {
    if (row.state === 'SUSPENDED') return json({ error: 'suspended', message: 'record is SUSPENDED; restore required first' }, 409);
    if (row.state === 'RETIRED') return json({ error: 'retired', message: 'record is RETIRED; terminal' }, 409);
    const to = body.to;
    const transitionName = typeof body.transition === 'string' ? body.transition.toUpperCase() : '';
    const isTransfer = transitionName === 'TRANSFER';
    if (isTransfer) {
      if (row.state !== 'MINTED' && row.state !== 'LICENSED') return json({ error: 'bad_request', message: 'transfer requires MINTED or LICENSED' }, 400);
      if (!validTwinRef(body.twinRef)) return json({ error: 'bad_request', message: 'valid twinRef required for transfer' }, 400);
      const refs = parseJsonField(row.twin_refs, []);
      refs.push({ ...body.twinRef, updatedAt: now });
      await db.prepare('UPDATE twin_records SET twin_refs = ?, updated_at = ? WHERE record_id = ?').bind(JSON.stringify(refs), now, recordId).run();
      const audit = await appendAudit(db, { recordId, transition: 'TRANSFER', fromState: row.state, toState: row.state, proposer, approver, approvalBasis, timestamp: now, evidenceHash: await sha256Hex(JSON.stringify(body.twinRef)), detail: JSON.stringify({ twinRef: body.twinRef }) });
      const updated = await db.prepare('SELECT * FROM twin_records WHERE record_id = ?').bind(recordId).first();
      return json({ record: publicRecord(updated), audit }, 200);
    }
    if (!STATES.includes(to)) return json({ error: 'bad_request', message: 'unknown target state' }, 400);
    if (to === 'SUSPENDED') return json({ error: 'bad_request', message: 'SUSPENDED is entered only by reconciliation' }, 400);
    if (!TRANSITIONS[row.state].includes(to)) return json({ error: 'bad_request', message: `illegal transition ${row.state} -> ${to}` }, 400);
    if (to === 'ATTESTED' && parseJsonField(row.evidence, []).length === 0) return json({ error: 'bad_request', message: 'attestation requires at least one evidence entry' }, 400);
    let refs = parseJsonField(row.twin_refs, []);
    if (body.twinRef != null) {
      if (!validTwinRef(body.twinRef)) return json({ error: 'bad_request', message: 'invalid twinRef' }, 400);
      refs = refs.concat([{ ...body.twinRef, updatedAt: now }]);
    }
    const detail = body.detail != null ? JSON.stringify(body.detail) : null;
    await db.prepare('UPDATE twin_records SET state = ?, prior_state = ?, twin_refs = ?, updated_at = ? WHERE record_id = ?').bind(to, row.state, JSON.stringify(refs), now, recordId).run();
    const audit = await appendAudit(db, { recordId, transition: transitionName || `TO_${to}`, fromState: row.state, toState: to, proposer, approver, approvalBasis, timestamp: now, evidenceHash: detail ? await sha256Hex(detail) : '', detail });
    const updated = await db.prepare('SELECT * FROM twin_records WHERE record_id = ?').bind(recordId).first();
    return json({ record: publicRecord(updated), audit }, 200);
  }

  return json({ error: 'bad_request', message: 'unknown action' }, 400);
}

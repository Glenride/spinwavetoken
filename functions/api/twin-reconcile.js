/**
 * Jackson Arc — reconciliation sweep (M4).
 *
 * POST /api/twin-reconcile — operator only (Bearer JACKSON_ARC_OPERATOR_TOKEN).
 * Body: { recordId?: string, approver, approvalBasis }. With no recordId,
 * every checkable record is swept. For each record with a live twin
 * reference, the sweep reads the twin contract on Base Sepolia (chain
 * 84532, public RPC) and compares chain state + holder against the
 * record. Any break suspends the record (SUSPENDED, prior state saved)
 * and writes a BREAK audit entry carrying both sides' observed state.
 * A clean check writes a RECONCILE entry. SUSPENDED and RETIRED records
 * are skipped (SUSPENDED is already flagged; RETIRED is terminal).
 *
 * Break types (spec section 4.2): missing_mirror (record claims a twin
 * the chain does not know), value_mismatch (state or holder differs),
 * identifier_mismatch (twin reference does not resolve: no code at the
 * contract address, or the record hash is unknown on-chain). Override
 * detection is procedural: a chain transition with no matching audit
 * entry surfaces as a value mismatch on the next sweep.
 *
 * Chain-state equivalence: record REINSTATED counts as MINTED-equivalent
 * (reinstatement completes when the twin re-issues; the record passes
 * through REINSTATED on its way back to MINTED).
 *
 * Twin contract view (JacksonArcTwin.getTwin, selector 0x650ecc2b):
 *   getTwin(bytes32) -> (uint8 state, address holder, bytes32 termsHash,
 *   uint256 updatedAt); states: 0 None, 1 Attested, 2 Minted, 3 Licensed,
 *   4 Burned. The recordHash is stored in the twin reference at mint
 *   time (keccak256 of the record id, computed off-chain); this endpoint
 *   never needs keccak.
 */

const SEPOLIA_RPC = 'https://sepolia.base.org';
const SEPOLIA_CHAIN_ID = 84532;
const GET_TWIN_SELECTOR = '0x650ecc2b';
const GENESIS_HASH = '0'.repeat(64);

const CHAIN_STATE_NAMES = ['None', 'Attested', 'Minted', 'Licensed', 'Burned'];
const RECORD_TO_CHAIN = { ATTESTED: 1, MINTED: 2, REINSTATED: 2, LICENSED: 3, BURNED: 4 };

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

async function rpc(method, params) {
  const res = await fetch(SEPOLIA_RPC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`rpc http ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(`rpc ${data.error.message || 'error'}`);
  return data.result;
}

function decodeGetTwin(hex) {
  const body = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (body.length < 256) throw new Error('short getTwin return');
  const w0 = body.slice(0, 64), w1 = body.slice(64, 128), w2 = body.slice(128, 192), w3 = body.slice(192, 256);
  return {
    state: parseInt(w0.slice(-2), 16),
    holder: '0x' + w1.slice(-40),
    termsHash: '0x' + w2,
    updatedAt: parseInt(w3, 16),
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

function parseJsonField(text, fallback) {
  try { return JSON.parse(text || ''); } catch { return fallback; }
}

export async function onRequestPost({ request, env }) {
  if (!env.SPINWAVE_DB) return json({ error: 'not_configured' }, 500);
  if (!env.JACKSON_ARC_OPERATOR_TOKEN) return json({ error: 'operator_not_configured' }, 503);
  if (!requireOperator(request, env)) return json({ error: 'unauthorized' }, 401);
  const db = env.SPINWAVE_DB;
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return json({ error: 'bad_request' }, 400);
  const approver = typeof body.approver === 'string' ? body.approver.trim() : '';
  const approvalBasis = typeof body.approvalBasis === 'string' ? body.approvalBasis.trim() : '';
  if (!approver || !approvalBasis) return json({ error: 'bad_request', message: 'approver and approvalBasis required' }, 400);
  const proposer = typeof body.proposer === 'string' && body.proposer.trim() ? body.proposer.trim() : 'jackson-arc-reconcile';
  const now = Math.floor(Date.now() / 1000);

  let rows;
  if (body.recordId) {
    const row = await db.prepare('SELECT * FROM twin_records WHERE record_id = ?').bind(body.recordId).first();
    if (!row) return json({ error: 'not_found' }, 404);
    rows = [row];
  } else {
    rows = (await db.prepare('SELECT * FROM twin_records ORDER BY created_at ASC').all()).results || [];
  }

  const results = [];
  for (const row of rows) {
    const recordId = row.record_id;
    if (row.state === 'SUSPENDED' || row.state === 'RETIRED') {
      results.push({ recordId, checked: false, reason: row.state.toLowerCase() });
      continue;
    }
    const refs = parseJsonField(row.twin_refs, []);
    const ref = refs.length ? refs[refs.length - 1] : null;
    if (!ref) {
      results.push({ recordId, checked: false, reason: 'no_twin', recordState: row.state });
      continue;
    }
    if (ref.chainId !== SEPOLIA_CHAIN_ID) {
      results.push({ recordId, checked: false, reason: 'unsupported_chain', chainId: ref.chainId });
      continue;
    }
    let observed;
    try {
      const code = await rpc('eth_getCode', [ref.contract, 'latest']);
      if (!code || code === '0x') {
        observed = { breakType: 'identifier_mismatch', detail: 'no code at twin contract address', contract: ref.contract };
      } else {
        const data = GET_TWIN_SELECTOR + ref.recordHash.slice(2);
        const raw = await rpc('eth_call', [{ to: ref.contract, data }, 'latest']);
        const twin = decodeGetTwin(raw);
        observed = { chainState: twin.state, chainStateName: CHAIN_STATE_NAMES[twin.state] || 'unknown', holder: twin.holder, termsHash: twin.termsHash, updatedAt: twin.updatedAt };
      }
    } catch (e) {
      results.push({ recordId, checked: false, reason: 'rpc_error', message: String(e && e.message ? e.message : e) });
      continue;
    }
    if (observed.breakType) {
      const detail = JSON.stringify({ breakType: observed.breakType, observedRecord: { state: row.state, twinRef: ref }, observedChain: observed, rpcUrl: SEPOLIA_RPC, checkedAt: now });
      await db.prepare('UPDATE twin_records SET state = ?, prior_state = ?, updated_at = ? WHERE record_id = ?').bind('SUSPENDED', row.state, now, recordId).run();
      const audit = await appendAudit(db, { recordId, transition: 'BREAK', fromState: row.state, toState: 'SUSPENDED', proposer, approver, approvalBasis, timestamp: now, evidenceHash: await sha256Hex(detail), detail });
      results.push({ recordId, checked: true, break: true, breakType: observed.breakType, fromState: row.state, toState: 'SUSPENDED', audit });
      continue;
    }
    const expected = RECORD_TO_CHAIN[row.state];
    let breakType = null;
    if (expected == null) {
      breakType = row.state === 'DRAFT' ? 'missing_mirror' : 'value_mismatch';
    } else if (observed.chainState === 0) {
      breakType = 'missing_mirror';
    } else if (observed.chainState !== expected) {
      breakType = 'value_mismatch';
    } else if ((observed.chainState === 2 || observed.chainState === 3) && observed.holder.toLowerCase() !== String(ref.holder).toLowerCase()) {
      breakType = 'value_mismatch';
    }
    if (breakType) {
      const detail = JSON.stringify({ breakType, observedRecord: { state: row.state, twinRef: ref }, observedChain: observed, rpcUrl: SEPOLIA_RPC, checkedAt: now });
      await db.prepare('UPDATE twin_records SET state = ?, prior_state = ?, updated_at = ? WHERE record_id = ?').bind('SUSPENDED', row.state, now, recordId).run();
      const audit = await appendAudit(db, { recordId, transition: 'BREAK', fromState: row.state, toState: 'SUSPENDED', proposer, approver, approvalBasis, timestamp: now, evidenceHash: await sha256Hex(detail), detail });
      results.push({ recordId, checked: true, break: true, breakType, fromState: row.state, toState: 'SUSPENDED', observed, audit });
    } else {
      const detail = JSON.stringify({ observedRecord: { state: row.state }, observedChain: observed, rpcUrl: SEPOLIA_RPC, checkedAt: now });
      const audit = await appendAudit(db, { recordId, transition: 'RECONCILE', fromState: row.state, toState: row.state, proposer, approver, approvalBasis, timestamp: now, evidenceHash: await sha256Hex(detail), detail });
      results.push({ recordId, checked: true, break: false, recordState: row.state, observed, audit });
    }
  }
  return json({ results, sweptAt: now }, 200);
}

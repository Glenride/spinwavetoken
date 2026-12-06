/**
 * GET /api/pearls/snapshot — Pearls shortage records stored in SpinWave.
 * Public, read-only. ?date=latest (default) or ?date=YYYY-MM-DD.
 *
 * SpinWave is Glenride's database/storage layer; Pearls' drug-shortage
 * snapshot records are stored here as copies (the dated-dir JSON files
 * remain canonical during transition). This endpoint never writes.
 * A missing date is 404 { error: 'not_found' } — never a placeholder.
 * witness_attestation_id is null until a Witness attestation binds to
 * the snapshot; null means unattested, never certified.
 */

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function parseOrNull(text) {
  if (text == null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function onRequestGet({ request, env }) {
  if (!env.SPINWAVE_DB) return json({ error: 'not_configured' }, 500);
  const url = new URL(request.url);
  const dateParam = (url.searchParams.get('date') || 'latest').trim();
  const db = env.SPINWAVE_DB;

  let snap = null;
  if (dateParam === 'latest') {
    snap = await db
      .prepare(
        'SELECT snapshot_date, asset_id, sources_json, notes, event_count, presentation_count, content_hash, witness_attestation_id, zenodo_doi, anchor_tx, ingested_at FROM pearls_snapshots ORDER BY snapshot_date DESC LIMIT 1',
      )
      .first();
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
    snap = await db
      .prepare(
        'SELECT snapshot_date, asset_id, sources_json, notes, event_count, presentation_count, content_hash, witness_attestation_id, zenodo_doi, anchor_tx, ingested_at FROM pearls_snapshots WHERE snapshot_date = ?',
      )
      .bind(dateParam)
      .first();
  } else {
    return json({ error: 'bad_request' }, 400);
  }
  if (!snap) return json({ error: 'not_found' }, 404);

  const { results: events } = await db
    .prepare(
      'SELECT event_id, generic_name, rxcui, ndc_json, dosage_form, therapeutic_category_json, status, presentation_statuses_json, presentation_count, first_posted_date, last_update_date, resolved_date, shortage_reason, sole_source_stated, confidence, source_id, source_url, record_hash FROM pearls_events WHERE snapshot_date = ? ORDER BY generic_name',
    )
    .bind(snap.snapshot_date)
    .all();

  return json(
    {
      snapshot: {
        snapshot_date: snap.snapshot_date,
        asset_id: snap.asset_id,
        sources: parseOrNull(snap.sources_json),
        notes: snap.notes,
        event_count: snap.event_count,
        presentation_count: snap.presentation_count,
        content_hash: snap.content_hash,
        witness_attestation_id: snap.witness_attestation_id,
        zenodo_doi: snap.zenodo_doi,
        anchor_tx: snap.anchor_tx,
        ingested_at: snap.ingested_at,
      },
      events: (events || []).map((e) => ({
        event_id: e.event_id,
        generic_name: e.generic_name,
        rxcui: e.rxcui,
        ndc: parseOrNull(e.ndc_json),
        dosage_form: e.dosage_form,
        therapeutic_category: parseOrNull(e.therapeutic_category_json),
        status: e.status,
        presentation_statuses: parseOrNull(e.presentation_statuses_json),
        presentation_count: e.presentation_count,
        first_posted_date: e.first_posted_date,
        last_update_date: e.last_update_date,
        resolved_date: e.resolved_date,
        shortage_reason: e.shortage_reason,
        sole_source_stated: e.sole_source_stated === 1,
        confidence: e.confidence,
        source_id: e.source_id,
        source_url: e.source_url,
        record_hash: e.record_hash,
      })),
    },
    200,
  );
}

// outbound.js
// The OUTBOUND REDACTION layer: the single chokepoint every external surface
// (webhooks now; notifications / exports later) routes its payloads through, so
// nothing leaves the platform carrying secrets or raw cell data unless a
// workspace has EXPLICITLY opted in to revealing exemplars.
//
// Two defenses, both reusing existing primitives:
//   1. finding exemplars (expected_value / actual_value), the row key, and the
//      raw diagnosis are RAW cell data (PII / PCI). By DEFAULT they are masked to
//      a length + a sha256 (a "hashed exemplar": correlatable, not readable).
//      reveal=true (the per-workspace opt-in) passes the raw values through.
//   2. the assembled payload is run through redact.js `redact()`, so any value
//      under a secret-NAMED key can never appear in an outbound body — the reason
//      connection credentials never leak outward, regardless of the opt-in.
//
// Authoritative engine totals (counts, verdict, evidenceHash, the evidence
// signature) are NOT secrets — they are the whole point of the event — and are
// always included, read straight from the stored run row (never recomputed).

import crypto from 'node:crypto';
import { redact } from './redact.js';

export const OUTBOUND_SCHEMA = 'map.outbound-event/v1';
export const REVEAL_MASKED = 'masked';
export const REVEAL_REVEALED = 'revealed';
// Cap on exemplars per payload (the stored findings are already a bounded sample).
export const OUTBOUND_FINDING_LIMIT = 50;

function sha256Hex(s) { return crypto.createHash('sha256').update(String(s), 'utf8').digest('hex'); }
function safeParse(j) { try { return JSON.parse(j); } catch { return null; } }

// Mask one raw cell value into a non-readable, correlatable token (or null).
export function maskExemplar(value) {
  if (value === null || value === undefined) return null;
  const s = String(value);
  return { masked: true, sha256: 'sha256:' + sha256Hex(s), length: s.length };
}

// The outbound view of ONE finding row (a snake_case DB row). Structural fields
// (severity / type / column / message) are engine-authored and always safe; raw
// cell data is masked unless reveal is on. The diagnosis is omitted while masked
// because it can carry raw source/target exemplars.
export function outboundFinding(row, { reveal = false } = {}) {
  const base = {
    severity: row.severity ?? null,
    type: row.type ?? null,
    column: row.column_name ?? null,
    message: row.message ?? null,
  };
  if (reveal) {
    return {
      ...base,
      key: row.key_json ?? null,
      expectedValue: row.expected_value ?? null,
      actualValue: row.actual_value ?? null,
      diagnosis: row.diagnosis_json ? safeParse(row.diagnosis_json) : null,
    };
  }
  return {
    ...base,
    key: maskExemplar(row.key_json),
    expectedValue: maskExemplar(row.expected_value),
    actualValue: maskExemplar(row.actual_value),
  };
}

/**
 * Build the signed-event BODY object for a terminal run.
 * @param {object} args
 * @param {string} args.type            event type (e.g. 'run.completed')
 * @param {string} args.eventId         the deterministic event id
 * @param {string} args.workspaceId
 * @param {string} args.createdAt       event creation ISO timestamp
 * @param {object} args.runRow          the stored verification_runs row (authoritative totals)
 * @param {object[]} [args.findingRows] the stored findings sample (snake_case rows)
 * @param {boolean} [args.reveal]       reveal raw exemplars (per-workspace opt-in)
 * @returns {object} the redacted payload object (no secret-named field survives)
 */
export function buildRunEventPayload({ type, eventId, workspaceId, createdAt, runRow, findingRows = [], reveal = false }) {
  const r = runRow;
  const payload = {
    schema: OUTBOUND_SCHEMA,
    type,
    event: { id: eventId, workspaceId, createdAt },
    revealMode: reveal ? REVEAL_REVEALED : REVEAL_MASKED,
    run: {
      id: r.id,
      projectId: r.project_id,
      tablePairId: r.table_pair_id,
      status: r.status,
      verdict: r.verdict ?? null,
      // authoritative engine totals — read from the stored row, never recomputed
      sourceRowCount: r.source_row_count ?? null,
      targetRowCount: r.target_row_count ?? null,
      matchedRows: r.matched_rows ?? null,
      mismatchedRows: r.mismatched_rows ?? null,
      missingRows: r.missing_rows ?? null,
      extraRows: r.extra_rows ?? null,
      aggregateFailures: r.aggregate_failures ?? null,
      evidenceHash: r.evidence_hash ?? null,
      rulesHash: r.rules_hash ?? null,
      engineVersion: r.engine_version ?? null,
      completedAt: r.completed_at ?? null,
      // evidence is referenced by id + signed hash; the bundle itself never rides along
      signedEvidence: r.evidence_signature ? {
        alg: r.signature_alg ?? 'ed25519',
        keyId: r.signing_key_id ?? null,
        publicKey: r.signing_public_key ?? null,
        evidenceHash: r.evidence_hash ?? null,
        signature: r.evidence_signature,
      } : null,
      links: {
        report: r.report_html_path ? `/api/runs/${r.id}/report` : null,
        evidence: r.evidence_json_path ? `/api/runs/${r.id}/evidence` : null,
        signature: r.signature_json_path ? `/api/runs/${r.id}/signature` : null,
        findings: `/api/runs/${r.id}/findings`,
      },
    },
    findings: findingRows.slice(0, OUTBOUND_FINDING_LIMIT).map((f) => outboundFinding(f, { reveal })),
  };
  // belt-and-braces: strip any value under a secret-named key, anywhere.
  return redact(payload);
}

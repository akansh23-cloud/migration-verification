// evidence.js
// Audit-grade evidence helpers layered ON TOP of the deterministic engine.
// Nothing here changes a count, a hash, or a verdict — it only fingerprints and
// describes what the engine already decided.
//
// Why a *canonical* digest rather than a raw byte hash of reconciliation.json:
// the engine result carries wall-clock fields (meta.generatedAt, timings.*)
// that legitimately differ run-to-run. If we hashed the file bytes, the same
// source + target + rules would produce a different "evidence hash" every run,
// which is useless for an audit ("prove this is the same evidence you signed").
// So the evidence hash is computed over a STABLE projection of the result with
// the volatile fields removed and object keys sorted. Same data, same checks =>
// same hash, forever. The full result (with timings) is still written to disk
// for humans; the hash is the reproducible fingerprint of its *content*.

import crypto from 'node:crypto';

// Deterministic JSON: sort object keys recursively so serialization is stable.
export function stableStringify(value) {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortKeys(v[k]);
    return out;
  }
  return v;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// Fields that vary between two otherwise-identical runs. Stripped before hashing
// so the evidence hash is reproducible.
const VOLATILE_PATHS = [
  ['meta', 'generatedAt'],
  ['timings'],
];

// A stable, content-only projection of an engine result.
export function evidenceProjection(result) {
  const clone = JSON.parse(JSON.stringify(result));
  for (const pth of VOLATILE_PATHS) {
    let node = clone;
    for (let i = 0; i < pth.length - 1; i++) node = node?.[pth[i]];
    if (node) delete node[pth[pth.length - 1]];
  }
  return clone;
}

// The reproducible fingerprint of a reconciliation's content.
// sha256:<hex> so the algorithm travels with the value.
export function evidenceHash(result) {
  return 'sha256:' + sha256(stableStringify(evidenceProjection(result)));
}

// Hash of the *effective rules* actually applied (key, types, tolerances,
// thresholds, normalization flags). Lets an auditor prove the same checks ran.
export function rulesHash(effectiveRules) {
  // tableLabel / now are presentation/timing, not part of "what was checked".
  const { tableLabel, now, ...checked } = effectiveRules || {};
  return 'sha256:' + sha256(stableStringify(checked));
}

// Build the manifest object for a run. evidenceHash is computed from the result
// content; the caller supplies start/complete timestamps and identity fields.
export function buildManifest({
  runId,
  engineVersion,
  startedAt,
  completedAt,
  sourceName,
  targetName,
  keyColumns,
  effectiveRules,
  result,
}) {
  return {
    schemaVersion: 1,
    tool: 'migration-assurance-platform/verification-engine',
    runId,
    engineVersion,
    startedAt,
    completedAt,
    sourceName: sourceName ?? null,
    targetName: targetName ?? null,
    keyColumns: keyColumns ?? null,
    rulesHash: rulesHash(effectiveRules),
    evidenceHash: evidenceHash(result),
    verdict: result?.verdict ?? 'ERROR',
  };
}

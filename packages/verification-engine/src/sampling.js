// sampling.js
// Deterministic sampling for keyed row diffing above a size threshold.
//
// THE WHOLE POINT, and the thing naive implementations get wrong:
// you cannot sample the source and the target independently with LIMIT,
// TABLESAMPLE, or ORDER BY RANDOM(). Those pick *different* rows on each side,
// so a clean comparison proves nothing — you would be diffing source rows
// against unrelated target rows. The sample membership must be a pure function
// of the key, so that both sides independently select the *same* set of keys
// without coordinating.
//
// We select a key iff:  fnv1a64(canonicalKey) mod modulus < band
//
// Because this depends only on the key, the source engine, the target engine,
// and this harness all agree on membership. The same predicate can even be
// pushed down into SQL (WHERE MOD(<stable hash of key>, modulus) < band) for a
// streaming executor against very large tables, provided both sides use the
// same hash. When the harness pulls rows itself, it applies this predicate, so
// agreement is guaranteed by construction.
//
// The band is chosen to land near a target number of sampled rows, so
// statistical confidence is roughly constant regardless of table size: a
// billion-row table and a ten-million-row table both get ~targetSampleRows
// sampled. The achieved rate is reported honestly (band/modulus), never the
// requested rate.

import { fnv1a64 } from './rowhash.js';
import { Buffer } from 'node:buffer';

export const DEFAULT_MODULUS = 1_000_000;
export const DEFAULT_FULL_DIFF_THRESHOLD = 500_000; // rows
export const DEFAULT_TARGET_SAMPLE_ROWS = 50_000;

// Plan a sample given a (known or estimated) row count.
// Returns { mode, modulus, band, rate, expectedSampled, threshold, rowCount }.
//   mode: 'full'   -> hash every row (rowCount <= threshold)
//         'sampled'-> hash rows whose key hash falls in the band
export function planSample(rowCount, opts = {}) {
  const modulus = opts.modulus || DEFAULT_MODULUS;
  const threshold = opts.fullDiffThreshold ?? DEFAULT_FULL_DIFF_THRESHOLD;
  const target = opts.targetSampleRows || DEFAULT_TARGET_SAMPLE_ROWS;

  if (rowCount == null || rowCount <= threshold) {
    return {
      mode: 'full',
      modulus,
      band: modulus,
      rate: 1,
      expectedSampled: rowCount ?? null,
      threshold,
      rowCount: rowCount ?? null,
    };
  }

  // band/modulus ≈ target/rowCount, clamped to [1, modulus].
  let band = Math.round((modulus * target) / rowCount);
  band = Math.max(1, Math.min(modulus, band));
  const rate = band / modulus;
  return {
    mode: 'sampled',
    modulus,
    band,
    rate,
    expectedSampled: Math.round(rowCount * rate),
    threshold,
    rowCount,
  };
}

// Pure membership predicate. keyDigest is the canonical key string from
// rowhash.rowKey (hex). In 'full' mode everything is in.
export function shouldSample(keyDigest, plan) {
  if (plan.mode === 'full') return true;
  const h = fnv1a64(Buffer.from(keyDigest, 'utf8'));
  return Number(h % BigInt(plan.modulus)) < plan.band;
}

// Honesty helper: with per-row inclusion probability p (= plan.rate), how many
// rows must a defect touch before we detect it with at least `confidence`
// probability? Detection prob for a defect of size n is 1-(1-p)^n, so the
// floor is ceil( ln(1-confidence) / ln(1-p) ).
export function detectionFloor(rate, confidence = 0.99) {
  if (rate >= 1) return 1;
  if (rate <= 0) return Infinity;
  return Math.ceil(Math.log(1 - confidence) / Math.log(1 - rate));
}

// A SQL predicate string for pushdown documentation. Advisory only — the
// engine-native hash must match on both sides for pushdown to be valid.
export function samplePredicateSQL(plan, keyExpr = '<key>') {
  if (plan.mode === 'full') return null;
  return `MOD(ABS(HASH(${keyExpr})), ${plan.modulus}) < ${plan.band}`;
}

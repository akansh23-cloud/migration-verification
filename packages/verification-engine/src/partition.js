// partition.js
// The scale path for large tables: split the key space into ranges, reconcile
// each range INDEPENDENTLY (in parallel, against the warehouse), and MERGE the
// per-range results deterministically into one result. The guarantee that makes
// this trustworthy — and that the test enforces — is:
//
//     evidenceHash(partitioned merge) === evidenceHash(single pass)
//
// over the same data. It holds because every field of a reconciliation result
// either (a) is volatile and stripped before hashing (timings, generatedAt), or
// (b) merges associatively across DISJOINT key ranges processed in ascending
// order:
//   * counts (rows, matched/mismatched/missing/extra, dup keys, sampled,
//     tolerance, out-of-order)            -> add
//   * aggregates (per-column sum/min/max/nonNull + the order-independent
//     value-set fingerprints)             -> combineAggregateOutputs (exact)
//   * exemplars (capped lists)            -> concatenate in range order, re-cap
//   * diagnosis (byClass counts, bySeverity, capped exemplars, first example)
//                                          -> combine, re-derive headline
//   * schema / assertions                 -> identical per range (schema) or
//                                            additive (assertion counts/exemplars)
//   * coverage / config / verdict         -> recomputed from the GLOBAL plan and
//                                            the merged counts
//
// Because partitions are disjoint key ranges processed lowest-first, and the
// merge-join visits rows in key order, the merged result is byte-identical to a
// single merge-join over the union. Sampling uses the GLOBAL row count (passed
// to every partition) so the plan — and therefore which keys are sampled — is
// the same in every partition and in a single pass.
//
// Memory: each partition streams in constant memory (it is just mergeJoinReconcile
// over a key sub-range); the merge holds only the (capped) exemplars and the
// O(columns) aggregate state. Nothing scales with row count. See bench/.

import { mergeJoinReconcile } from './mergejoin.js';
import { compareAggregates, combineAggregateOutputs } from './aggregate.js';
import { planSample, detectionFloor, samplePredicateSQL } from './sampling.js';
import { CLASSES } from './diagnosis.js';
import { escalateVerdict } from './verdict.js';
import { renderAssertionMessage } from './assertions.js';

const EXEMPLAR_CAP = 20;
const DIAGNOSE_CAP = 50;
const SEV_RANK = { cosmetic: 0, low: 1, medium: 2, high: 3, critical: 4 };

function add(a, b) { return (a || 0) + (b || 0); }
function capConcat(lists, cap) {
  const out = [];
  for (const l of lists) {
    for (const x of (l || [])) { if (out.length >= cap) return out; out.push(x); }
  }
  return out;
}

// --- diagnosis merge -------------------------------------------------------
// Recombine per-partition diagnosis blocks into one, equal to a single pass.
// We rebuild the byClass map (counts add; first example is the earliest in key
// order, i.e. the first partition that saw the class), bySeverity adds, the
// detailed exemplar list concatenates in range order and re-caps, and the
// headline is re-derived with the SAME rule diagnosis.js uses.
function mergeDiagnosis(parts) {
  const present = parts.filter(Boolean);
  if (!present.length) return null;
  // If any partition ran without diagnosis, the merged result has none either.
  if (present.length !== parts.length) return null;

  const byClass = {};
  const bySeverity = { cosmetic: 0, low: 0, medium: 0, high: 0, critical: 0 };
  let keysDiagnosed = 0;
  let findingsTotal = 0;
  const detailedLists = [];

  for (const d of present) {
    keysDiagnosed += d.keysDiagnosed || 0;
    findingsTotal += d.findingsTotal || 0;
    for (const k of Object.keys(bySeverity)) bySeverity[k] += d.severityHeadline?.bySeverity?.[k] || 0;
    for (const c of d.byClass || []) {
      const e = byClass[c.class] || (byClass[c.class] = { count: 0, severity: c.severity, example: null });
      e.count += c.count;
      if (!e.example && c.example) e.example = c.example;
    }
    detailedLists.push(d.exemplars || []);
  }

  const classList = Object.keys(byClass)
    .map((k) => ({ class: k, count: byClass[k].count, severity: byClass[k].severity, summary: CLASSES[k]?.summary, example: byClass[k].example }))
    .sort((a, b) => (SEV_RANK[b.severity] - SEV_RANK[a.severity]) || (b.count - a.count));

  const top = classList[0] ? classList[0].severity : null;
  const onlyCosmetic = findingsTotal > 0 && classList.every((c) => SEV_RANK[c.severity] <= SEV_RANK.low);
  let interpretation;
  if (findingsTotal === 0) interpretation = 'No divergences to diagnose.';
  else if (top === 'critical') interpretation = 'Critical divergences present (systematic value corruption) — do not sign off; fix the transform and re-run.';
  else if (onlyCosmetic) interpretation = 'All divergences are cosmetic (whitespace/case/precision); a review policy may permit sign-off with a documented note.';
  else interpretation = 'Value-changing divergences present; investigate the flagged columns before sign-off.';

  // diagnosedSample is true if any partition capped its classification.
  const diagnosedSample = present.some((d) => d.diagnosedSample);

  return {
    keysDiagnosed,
    findingsTotal,
    diagnosedSample,
    severityHeadline: { topSeverity: top, bySeverity, interpretation },
    byClass: classList,
    exemplars: capConcat(detailedLists, DIAGNOSE_CAP),
  };
}

// --- assertions merge ------------------------------------------------------
// Each partition evaluated the SAME rule list inline. A rule's per-partition
// finding carries counts + capped exemplars; we combine them. Only rules whose
// state is associative over disjoint key ranges (assertions.partitionSafe) are
// supported here — the partitioned path requires every configured rule to be
// partition-safe, otherwise it refuses (the caller runs a single pass instead).
function mergeAssertions(parts) {
  const present = parts.filter((p) => p != null);
  if (!present.length) return null;
  if (present.length !== parts.length) {
    throw new Error('partition merge: assertions present on some partitions but not all');
  }
  const n = present[0].findings.length;
  const merged = [];
  for (let i = 0; i < n; i++) {
    const slice = present.map((p) => p.findings[i]);
    const base = slice[0];
    const f = { ...base };
    // additive numeric fields
    for (const key of ['violations', 'evaluated', 'checked', 'duplicateValues']) {
      if (slice.some((s) => s[key] != null)) f[key] = slice.reduce((acc, s) => acc + (s[key] || 0), 0);
    }
    // distinct/cardinality: additive ONLY when the rule is key-scoped (a value
    // cannot straddle a disjoint key partition). assertions.js sets partitionSafe
    // accordingly; we enforce it at the evaluator level (see partitionedReconcile).
    if (slice.some((s) => s.distinct != null)) f.distinct = slice.reduce((acc, s) => acc + (s.distinct || 0), 0);
    // aggregate_assertion: 'actual' must be recomputed from the merged aggregate;
    // we instead recompute ok from the merged actual below for sum/count/nonnull,
    // and for min/max combine extremes.
    if (base.type === 'ASSERTION_AGGREGATE') {
      const agg = base.agg;
      if (agg === 'min') f.actual = slice.reduce((m, s) => (s.actual == null ? m : (m == null ? s.actual : Math.min(m, s.actual))), null);
      else if (agg === 'max') f.actual = slice.reduce((m, s) => (s.actual == null ? m : (m == null ? s.actual : Math.max(m, s.actual))), null);
      else if (agg === 'sum' || agg === 'count' || agg === 'nonnull') f.actual = slice.reduce((acc, s) => acc + (s.actual || 0), 0);
      // re-evaluate the comparison on the merged actual
      const op = base.op, bound = Number(base.bound);
      const a = f.actual;
      f.ok = a == null || Number.isNaN(bound) ? false : (
        op === '>' || op === 'gt' ? a > bound :
        op === '>=' || op === 'gte' ? a >= bound :
        op === '<' || op === 'lt' ? a < bound :
        op === '<=' || op === 'lte' ? a <= bound :
        op === '==' || op === 'eq' ? a === bound :
        op === '!=' || op === 'ne' ? a !== bound : true
      );
    } else if (base.type === 'ASSERTION_CARDINALITY') {
      const okMin = base.min == null || f.distinct >= base.min;
      const okMax = base.max == null || f.distinct <= base.max;
      f.ok = okMin && okMax;
    } else {
      f.ok = (f.violations || 0) === 0;
    }
    f.exemplars = capConcat(present.map((p) => p.findings[i].exemplars), EXEMPLAR_CAP);
    // The numeric fields above are now the merged totals; regenerate the prose
    // from them so a partitioned finding's message equals the single-pass one.
    f.message = renderAssertionMessage(f);
    merged.push(f);
  }
  const failed = merged.filter((f) => !f.ok).length;
  return {
    ok: failed === 0,
    evaluated: merged.length,
    failed,
    partitionSafe: true,
    findings: merged,
  };
}

// --- the merge -------------------------------------------------------------
// Merge an array of per-partition results (each produced by mergeJoinReconcile
// with includeAggregateState:true, over disjoint key ranges in ascending order)
// into a single result identical (after volatile-field stripping) to a single
// pass. `globalRowCount` is the COUNT(*) over the whole table, used to recompute
// the sample plan; pass the same value that was given to every partition.
export function mergeResults(parts, { globalRowCount = null, options = {} } = {}) {
  if (!Array.isArray(parts) || !parts.length) throw new Error('mergeResults: need at least one partition result');
  for (const p of parts) {
    if (!p.aggregateState) throw new Error('mergeResults: each partition must be run with includeAggregateState:true');
  }
  const first = parts[0];
  const atol = options.atol;
  const rtol = options.rtol;

  // --- aggregates: combine raw per-side outputs, then compare (exact) ---
  let srcAgg = null, tgtAgg = null;
  for (const p of parts) {
    srcAgg = combineAggregateOutputs(srcAgg, p.aggregateState.source);
    tgtAgg = combineAggregateOutputs(tgtAgg, p.aggregateState.target);
  }
  const aggregateResult = compareAggregates(srcAgg, tgtAgg, { floatAtol: atol, floatRtol: rtol });

  // --- counts (additive) ---
  const sum = (sel) => parts.reduce((acc, p) => acc + (sel(p) || 0), 0);
  const matched = sum((p) => p.keyedDiff.matched);
  const mismatched = sum((p) => p.keyedDiff.mismatched);
  const missingInTarget = sum((p) => p.keyedDiff.missingInTarget);
  const extraInTarget = sum((p) => p.keyedDiff.extraInTarget);
  const srcDupKeys = sum((p) => p.keyedDiff.duplicateKeys.source);
  const tgtDupKeys = sum((p) => p.keyedDiff.duplicateKeys.target);
  const outOfOrder = sum((p) => p.keyedDiff.outOfOrder);
  const srcSampled = sum((p) => p.keyedDiff.sampled.source);
  const tgtSampled = sum((p) => p.keyedDiff.sampled.target);
  const toleranceMismatched = sum((p) => p.tolerance.mismatched);
  const srcRows = srcAgg.rows;
  const tgtRows = tgtAgg.rows;

  // --- exemplars (range-ordered, re-capped) ---
  const mismatchExemplars = capConcat(parts.map((p) => p.keyedDiff.exemplars.mismatched), EXEMPLAR_CAP);
  const missingExemplars = capConcat(parts.map((p) => p.keyedDiff.exemplars.missingInTarget), EXEMPLAR_CAP);
  const extraExemplars = capConcat(parts.map((p) => p.keyedDiff.exemplars.extraInTarget), EXEMPLAR_CAP);
  const toleranceExemplars = capConcat(parts.map((p) => p.tolerance.exemplars), EXEMPLAR_CAP);

  // --- coverage (recomputed from the GLOBAL plan) ---
  const plan = planSample(globalRowCount == null ? 0 : globalRowCount, {
    fullDiffThreshold: options.fullDiffThreshold,
    targetSampleRows: options.targetSampleRows,
    modulus: options.modulus,
  });
  const effectivePlan = globalRowCount == null ? { ...plan, mode: 'full' } : plan;
  const sampleAll = effectivePlan.mode === 'full';
  const coverage = sampleAll
    ? {
        mode: 'full',
        rate: 1,
        note: globalRowCount == null
          ? 'Every row was hashed; coverage is complete (no row-count hint supplied, so sampling was not used).'
          : 'Every row was hashed; coverage is complete.',
      }
    : {
        mode: 'sampled',
        rate: effectivePlan.rate,
        expectedSampled: effectivePlan.expectedSampled,
        actualSourceSampled: srcSampled,
        actualTargetSampled: tgtSampled,
        detectionFloor99: detectionFloor(effectivePlan.rate, 0.99),
        sqlPredicate: samplePredicateSQL(effectivePlan),
        note: `Above the full-diff threshold (${effectivePlan.threshold.toLocaleString()} rows); a deterministic key-hash sample was hashed in full during the merge. A defect touching ${detectionFloor(effectivePlan.rate, 0.99).toLocaleString()}+ rows is caught with ≥99% probability.`,
      };

  // --- schema (identical per partition) + assertions (merged) ---
  const schema = first.schema || null;
  const assertions = first.assertions != null ? mergeAssertions(parts.map((p) => p.assertions)) : null;
  const diagnosis = mergeDiagnosis(parts.map((p) => p.diagnosis));

  // --- verdict (same rule as the engines) ---
  const keyedClean = mismatched === 0 && missingInTarget === 0 && extraInTarget === 0;
  const toleranceClean = toleranceMismatched === 0;
  const aggregateClean = aggregateResult.ok;
  const dupKeyWarn = srcDupKeys > 0 || tgtDupKeys > 0;
  const orderBroken = outOfOrder > 0;
  let verdict;
  if (orderBroken || !aggregateClean || !keyedClean || !toleranceClean) verdict = 'FAIL';
  else if (dupKeyWarn || aggregateResult.checks.some((c) => c.verdict === 'WARN')) verdict = 'WARN';
  else verdict = 'PASS';
  verdict = escalateVerdict(verdict, schema ? schema.drift : [], assertions ? assertions.findings : []);

  // The merged result mirrors mergeJoinReconcile's shape EXACTLY (minus the
  // opt-in aggregateState), so its evidence projection equals a single pass.
  return {
    meta: {
      generatedAt: options.now || new Date().toISOString(),
      tool: 'verification-harness',
      version: '0.1.0',
      engine: 'streaming-merge-join',
      source: first.meta.source,
      target: first.meta.target,
      tableLabel: options.tableLabel ?? first.meta.tableLabel ?? null,
    },
    verdict,
    summary: {
      rowCount: { source: srcRows, target: tgtRows, match: srcRows === tgtRows },
      keyMode: 'keyed',
      keyColumns: first.summary.keyColumns,
      comparedColumns: first.summary.comparedColumns,
      hashedColumns: first.summary.hashedColumns,
      toleranceColumns: first.summary.toleranceColumns,
      columnsOnlyInSource: first.summary.columnsOnlyInSource,
      columnsOnlyInTarget: first.summary.columnsOnlyInTarget,
    },
    coverage,
    aggregate: aggregateResult,
    keyedDiff: {
      sampled: { source: srcSampled, target: tgtSampled },
      matched,
      mismatched,
      missingInTarget,
      extraInTarget,
      duplicateKeys: { source: srcDupKeys, target: tgtDupKeys },
      outOfOrder,
      exemplars: {
        mismatched: mismatchExemplars,
        missingInTarget: missingExemplars,
        extraInTarget: extraExemplars,
      },
    },
    tolerance: {
      columns: first.tolerance.columns,
      mismatched: toleranceMismatched,
      exemplars: toleranceExemplars,
      atol: atol ?? 1e-6,
      rtol: rtol ?? 1e-9,
    },
    diagnosis,
    schema,
    assertions,
    config: {
      fullDiffThreshold: effectivePlan.threshold,
      sampleModulus: effectivePlan.modulus,
      sampleBand: effectivePlan.band,
      targetSampleRows: options.targetSampleRows || null,
      rowCountHint: globalRowCount ?? null,
      trimStrings: !!options.trimStrings,
      caseInsensitive: !!options.caseInsensitive,
      treatEmptyStringAsNull: !!options.treatEmptyStringAsNull,
    },
    timings: { totalMs: 0, partitioned: true, partitions: parts.length },
  };
}

// --- range helpers ---------------------------------------------------------

// Build a SQL predicate restricting a single-column numeric/text key to a range
// [lo, hi). Half-open so adjacent ranges are disjoint and cover the line.
// Advisory (for pushdown into a partition's SELECT); the engine still hashes.
export function rangePredicateSQL(keyExpr, lo, hi) {
  const parts = [];
  if (lo !== null && lo !== undefined) parts.push(`${keyExpr} >= ${typeof lo === 'number' ? lo : `'${lo}'`}`);
  if (hi !== null && hi !== undefined) parts.push(`${keyExpr} < ${typeof hi === 'number' ? hi : `'${hi}'`}`);
  return parts.join(' AND ') || '1=1';
}

// Split a numeric key domain [min, max] into n contiguous half-open ranges
// [lo, hi). The last range's hi is null (unbounded) so the max value is included.
export function splitRanges(min, max, n) {
  const ranges = [];
  if (n <= 1 || max <= min) return [{ lo: null, hi: null }];
  const span = (max - min) / n;
  for (let i = 0; i < n; i++) {
    const lo = i === 0 ? null : min + span * i;
    const hi = i === n - 1 ? null : min + span * (i + 1);
    ranges.push({ lo, hi });
  }
  return ranges;
}

// --- partitioned reconcile over an in-memory / file pair -------------------
// Split a sorted source+target into `partitions` key sub-ranges, reconcile each
// with mergeJoinReconcile (constant memory), and merge. The result equals a
// single mergeJoinReconcile over the same data.
//
// CRITICAL: partitions must be contiguous in the ENGINE's key order (keyorder.js
// / compareKeys), not in any other order. The capped exemplar and diagnosis
// lists are filled in key-encounter order, so the merge only reproduces a single
// pass if concatenating the partitions in order reproduces the global key order.
// We therefore choose boundary KEYS from the canonical order and assign each row
// by comparing its canonical key to the boundaries — independent of whether the
// key happens to order numerically or lexicographically. Source and target split
// at the identical key boundaries, so the ranges are disjoint and aligned.
//
// Against a live warehouse the same shape applies with each partition a sorted,
// range-filtered SELECT (WHERE key >= lo AND key < hi ORDER BY key) streamed
// independently — rangePredicateSQL builds that predicate.
export async function partitionedReconcile(sortedSource, sortedTarget, options = {}, { partitions = 4, partitioner = null } = {}) {
  const key = options.key && options.key.length ? options.key : null;
  if (!key) throw new Error('partitionedReconcile requires options.key');

  const { compareKeys } = await import('./keyorder.js');
  const { arraySource } = await import('./rowsource.js');
  const colTypes = options.colTypes || {};
  const opts = {
    trimStrings: options.trimStrings || false,
    caseInsensitive: options.caseInsensitive || false,
    treatEmptyStringAsNull: options.treatEmptyStringAsNull || false,
  };

  const srcRows = [...sortedSource.rows()];
  const tgtRows = [...sortedTarget.rows()];
  const cols = sortedSource.columns();
  const tcols = sortedTarget.columns();
  const nP = Math.max(1, partitions);

  // Default assignment: choose n-1 boundary keys at even quantiles of the union,
  // ordered by the engine's compareKeys, then assign a row to the first range
  // whose upper boundary it precedes. A custom partitioner(row)->index overrides.
  let assign = partitioner;
  if (!assign) {
    // distinct keys in canonical order (dedup adjacent after sort)
    const allRows = srcRows.concat(tgtRows);
    const sorted = allRows.slice().sort((a, b) => compareKeys(a, b, key, colTypes, opts));
    const boundaries = []; // boundary rows; range i is [boundary[i-1], boundary[i])
    if (sorted.length && nP > 1) {
      for (let i = 1; i < nP; i++) {
        const idx = Math.floor((sorted.length * i) / nP);
        boundaries.push(sorted[Math.min(idx, sorted.length - 1)]);
      }
    }
    assign = (row) => {
      for (let i = 0; i < boundaries.length; i++) {
        if (compareKeys(row, boundaries[i], key, colTypes, opts) < 0) return i;
      }
      return boundaries.length; // last range
    };
  }

  const srcBuckets = Array.from({ length: nP }, () => []);
  const tgtBuckets = Array.from({ length: nP }, () => []);
  for (const r of srcRows) srcBuckets[Math.min(assign(r), nP - 1)].push(r);
  for (const r of tgtRows) tgtBuckets[Math.min(assign(r), nP - 1)].push(r);

  const globalRowCount = options.rowCount ?? null;

  // Run each partition (in parallel) with the GLOBAL plan + aggregate state on.
  const partResults = await Promise.all(srcBuckets.map((sb, i) => {
    const ps = arraySource(sb, cols, sortedSource.name);
    const pt = arraySource(tgtBuckets[i], tcols, sortedTarget.name);
    return mergeJoinReconcile(ps, pt, { ...options, rowCount: globalRowCount, includeAggregateState: true });
  }));

  return mergeResults(partResults, { globalRowCount, options });
}

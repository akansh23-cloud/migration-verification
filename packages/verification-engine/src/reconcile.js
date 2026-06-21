// reconcile.js
// The orchestrator. Given a source RowSource and a target RowSource that
// should hold the same data after migration, it proves they match (or reports
// exactly where they don't) and returns a single structured result — the
// machine-readable product. report.js is a projection of this object.
//
// Order of operations is deliberate, cheap-gate-first:
//
//   1. Aggregate reconciliation (one scan each side): row count, per-column
//      SUM/MIN/MAX, non-null counts, order-independent value-set fingerprints.
//      A mismatch here fails fast and names the column.
//   2. Sample plan from the row count: full coverage below the threshold,
//      deterministic key-hash sampling above it (see sampling.js).
//   3. Keyed full-row hash diff over the sampled key set: builds a key->hash
//      map from the source (sampled keys only), then streams the target and
//      classifies every sampled key as matched / mismatched / missing / extra.
//   4. Tolerance comparison for approximate-numeric columns over matched keys.
//      (Those columns are excluded from the row hash by construction.)
//
// The result always reports the coverage actually achieved, the config used,
// and capped exemplars of any discrepancy, so it is auditable and a customer
// can challenge it — the same "transparent, not a price list" stance the
// assessment takes on estimates.

import { aggregate, compareAggregates } from './aggregate.js';
import { planSample, shouldSample, detectionFloor, samplePredicateSQL } from './sampling.js';
import { rowKey, rowHash } from './rowhash.js';
import { keyLabel } from './keyorder.js';
import { isApproxType } from './canonical.js';
import { compareApproxRecord } from './tolerance.js';
import { createDiagnoser } from './diagnosis.js';
import { diffSchema } from './schema.js';
import { evaluateAssertions } from './assertions.js';
import { escalateVerdict } from './verdict.js';

const EXEMPLAR_CAP = 20;

function intersect(a, b) {
  const setB = new Set(b);
  return a.filter((x) => setB.has(x));
}

export function reconcile(source, target, options = {}) {
  const t0 = Date.now();
  const opts = {
    trimStrings: options.trimStrings || false,
    caseInsensitive: options.caseInsensitive || false,
    treatEmptyStringAsNull: options.treatEmptyStringAsNull || false,
  };
  const colTypes = options.colTypes || {};
  const atol = options.atol;
  const rtol = options.rtol;

  // --- columns ---
  const srcCols = source.columns();
  const tgtCols = target.columns();
  const common = intersect(srcCols, tgtCols);
  const onlySource = srcCols.filter((c) => !tgtCols.includes(c));
  const onlyTarget = tgtCols.filter((c) => !srcCols.includes(c));
  const excluded = new Set(options.excludeColumns || []);
  const compareCols = common.filter((c) => !excluded.has(c));

  // --- schema drift (first-class) ---
  // Presence drift (added/dropped) is always detectable; type (retype) drift is
  // detected only when the caller supplies a SOURCE-side type map distinct from
  // the target's, otherwise type is unknown on a side and is not asserted.
  const schema = options.schemaDrift === false
    ? null
    : diffSchema(srcCols, tgtCols, {
        srcTypes: options.sourceColTypes || {},
        tgtTypes: colTypes,
        excludeColumns: options.excludeColumns || [],
      });

  // --- key ---
  let keyCols = options.key && options.key.length ? options.key.slice() : null;
  let keyMode = 'keyed';
  if (!keyCols) {
    keyMode = 'keyless';
    keyCols = compareCols.slice(); // full-row key: proves set equality, can't localise
  }
  const approxCols = compareCols.filter((c) => isApproxType(colTypes[c]));

  // ---------- pass 1: aggregates (one scan each) ----------
  const aggStart = Date.now();
  const srcAgg = aggregate(source.rows(), compareCols, colTypes, opts);
  const tgtAgg = aggregate(target.rows(), compareCols, colTypes, opts);
  const aggregateResult = compareAggregates(srcAgg, tgtAgg, {
    floatAtol: atol, floatRtol: rtol,
  });
  const aggMs = Date.now() - aggStart;

  // ---------- sample plan ----------
  const rowCount = Math.max(srcAgg.rows, tgtAgg.rows);
  const plan = planSample(rowCount, {
    fullDiffThreshold: options.fullDiffThreshold,
    targetSampleRows: options.targetSampleRows,
    modulus: options.modulus,
  });

  // ---------- pass 2: keyed full-row hash diff ----------
  const diffStart = Date.now();
  // Build key -> { hash, record } from source for SAMPLED keys only.
  const diagnose = options.diagnose !== false;
  const diagnoser = diagnose
    ? createDiagnoser({ cap: options.diagnoseCap || 50, columns: compareCols, colTypes, opts, atol, rtol })
    : null;
  let divergentKeys = 0;
  const srcMap = new Map();
  let srcSampled = 0;
  let srcDupKeys = 0;
  let hashedColumns = null;
  let toleranceColumns = null;
  for (const rec of source.rows()) {
    const k = rowKey(rec, keyCols, colTypes, opts);
    if (!shouldSample(k, plan)) continue;
    srcSampled++;
    const { hash, hashedColumns: hc, toleranceColumns: tc } = rowHash(rec, compareCols, colTypes, opts);
    if (hashedColumns === null) { hashedColumns = hc; toleranceColumns = tc; }
    if (srcMap.has(k)) srcDupKeys++;
    srcMap.set(k, { hash, label: keyLabel(rec, keyCols), record: (diagnose || approxCols.length) ? rec : null });
  }

  let matched = 0;
  let mismatched = 0;
  let missingInTarget = 0; // key sampled in source, absent in target
  let extraInTarget = 0;   // key sampled in target, absent in source
  let tgtSampled = 0;
  let tgtDupKeys = 0;
  let toleranceMismatched = 0;
  const mismatchExemplars = [];
  const missingExemplars = [];
  const extraExemplars = [];
  const toleranceExemplars = [];
  const seenTargetKeys = new Set();

  for (const rec of target.rows()) {
    const k = rowKey(rec, keyCols, colTypes, opts);
    if (!shouldSample(k, plan)) continue;
    tgtSampled++;
    if (seenTargetKeys.has(k)) tgtDupKeys++;
    seenTargetKeys.add(k);
    const src = srcMap.get(k);
    if (!src) {
      extraInTarget++;
      if (extraExemplars.length < EXEMPLAR_CAP) extraExemplars.push(keyLabel(rec, keyCols));
      continue;
    }
    const { hash } = rowHash(rec, compareCols, colTypes, opts);
    const hashMismatch = hash !== src.hash;
    if (!hashMismatch) {
      matched++;
    } else {
      mismatched++;
      if (mismatchExemplars.length < EXEMPLAR_CAP) {
        mismatchExemplars.push({ key: keyLabel(rec, keyCols) });
      }
    }
    // tolerance pass on approx columns for key-aligned rows
    let tolNotOk = false;
    if (approxCols.length && src.record) {
      const tol = compareApproxRecord(src.record, rec, approxCols, { atol, rtol });
      if (!tol.ok) {
        tolNotOk = true;
        toleranceMismatched++;
        if (toleranceExemplars.length < EXEMPLAR_CAP) {
          toleranceExemplars.push({ key: keyLabel(rec, keyCols), mismatches: tol.mismatches });
        }
      }
    }
    // diagnose any divergent row (value mismatch or out-of-tolerance) while
    // both records are in hand
    if ((hashMismatch || tolNotOk)) {
      divergentKeys++;
      if (diagnoser && src.record) diagnoser.add(keyLabel(rec, keyCols), src.record, rec);
    }
  }
  // keys sampled in source but never seen in target
  for (const [k, entry] of srcMap) {
    if (!seenTargetKeys.has(k)) {
      missingInTarget++;
      if (missingExemplars.length < EXEMPLAR_CAP) missingExemplars.push(entry.label);
    }
  }
  const diffMs = Date.now() - diffStart;
  const diagnosis = diagnoser ? diagnoser.finalize(divergentKeys) : null;

  // ---------- richer rules: deterministic assertions ----------
  // Per-column tolerance/equality profiles, referential integrity,
  // uniqueness/cardinality, and user-defined business assertions, all evaluated
  // by deterministic code over the same rows. Each is a finding with a severity.
  const assertions = evaluateAssertions({
    assertions: options.assertions,
    columnRules: options.columnRules,
    source, target, keyColumns: keyCols, colTypes, opts, atol, rtol, cap: EXEMPLAR_CAP,
  });

  // ---------- verdict ----------
  const keyedClean =
    mismatched === 0 && missingInTarget === 0 && extraInTarget === 0;
  const toleranceClean = toleranceMismatched === 0;
  const aggregateClean = aggregateResult.ok;
  const dupKeyWarn = srcDupKeys > 0 || tgtDupKeys > 0;

  let verdict;
  if (!aggregateClean || !keyedClean || !toleranceClean) {
    verdict = 'FAIL';
  } else if (dupKeyWarn || keyMode === 'keyless' || aggregateResult.checks.some((c) => c.verdict === 'WARN')) {
    verdict = 'WARN';
  } else {
    verdict = 'PASS';
  }
  // schema drift and failed assertions can only RAISE the verdict, never lower it.
  verdict = escalateVerdict(verdict, schema ? schema.drift : [], assertions ? assertions.findings : []);

  const coverage = plan.mode === 'full'
    ? { mode: 'full', rate: 1, note: 'Every row was hashed; coverage is complete.' }
    : {
        mode: 'sampled',
        rate: plan.rate,
        expectedSampled: plan.expectedSampled,
        actualSourceSampled: srcSampled,
        actualTargetSampled: tgtSampled,
        detectionFloor99: detectionFloor(plan.rate, 0.99),
        sqlPredicate: samplePredicateSQL(plan),
        note: `Above the full-diff threshold (${plan.threshold.toLocaleString()} rows); a deterministic key-hash sample was hashed in full. A defect touching ${detectionFloor(plan.rate, 0.99).toLocaleString()}+ rows is caught with ≥99% probability; below the threshold, run targeted full coverage on the affected key range.`,
      };

  return {
    meta: {
      generatedAt: options.now || new Date().toISOString(),
      tool: 'verification-harness',
      version: '0.1.0',
      source: source.name,
      target: target.name,
      tableLabel: options.tableLabel || null,
    },
    verdict,
    summary: {
      rowCount: { source: srcAgg.rows, target: tgtAgg.rows, match: srcAgg.rows === tgtAgg.rows },
      keyMode,
      keyColumns: options.key && options.key.length ? options.key : null,
      comparedColumns: compareCols,
      hashedColumns: hashedColumns || [],
      toleranceColumns: toleranceColumns || approxCols,
      columnsOnlyInSource: onlySource,
      columnsOnlyInTarget: onlyTarget,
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
      exemplars: {
        mismatched: mismatchExemplars,
        missingInTarget: missingExemplars,
        extraInTarget: extraExemplars,
      },
    },
    tolerance: {
      columns: approxCols,
      mismatched: toleranceMismatched,
      exemplars: toleranceExemplars,
      atol: atol ?? 1e-6,
      rtol: rtol ?? 1e-9,
    },
    diagnosis,
    schema,
    assertions,
    config: {
      fullDiffThreshold: plan.threshold,
      sampleModulus: plan.modulus,
      sampleBand: plan.band,
      targetSampleRows: options.targetSampleRows || null,
      trimStrings: opts.trimStrings,
      caseInsensitive: opts.caseInsensitive,
      treatEmptyStringAsNull: opts.treatEmptyStringAsNull,
    },
    timings: { aggregateMs: aggMs, keyedDiffMs: diffMs, totalMs: Date.now() - t0 },
  };
}

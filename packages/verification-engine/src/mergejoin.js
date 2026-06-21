// mergejoin.js
// The scale path. reconcile.js builds an in-memory key->hash map of the sampled
// source rows; that is simplest and fine up to the point where even the sampled
// key set is too large to hold. This reconciler removes that ceiling: given two
// streams ALREADY SORTED BY KEY (a sorted SELECT on each side, or sortByKey for
// files), it advances them in lockstep and never retains more than the two rows
// currently under comparison.
//
// One pass per side does everything at once: the aggregate gate (via the same
// accumulator as aggregate.js), the keyed full-row hash diff (same rowHash), the
// deterministic sample predicate (same shouldSample), and the float tolerance
// pass (same compareApproxRecord). Because both matching rows are in hand at the
// moment of comparison, the tolerance check needs no row retention either.
//
// The result object is intentionally identical in shape to reconcile()'s, so
// report.js and any downstream consumer treat the two engines interchangeably;
// meta.engine records which one ran.
//
// Sampling needs the row count up front (the plan is a function of it), but a
// streaming pass does not know it in advance. In production a warehouse answers
// COUNT(*) cheaply, so the caller passes options.rowCount; without it the
// reconciler runs full coverage (correct, just not sampled).

import { createAccumulator, compareAggregates } from './aggregate.js';
import { planSample, shouldSample, detectionFloor, samplePredicateSQL } from './sampling.js';
import { rowKey, rowHash } from './rowhash.js';
import { compareKeys, keyLabel } from './keyorder.js';
import { isApproxType } from './canonical.js';
import { compareApproxRecord } from './tolerance.js';
import { createDiagnoser } from './diagnosis.js';
import { diffSchema } from './schema.js';
import { normalizeAssertions, createAssertionEvaluator } from './assertions.js';
import { escalateVerdict } from './verdict.js';

const EXEMPLAR_CAP = 20;

function intersect(a, b) {
  const setB = new Set(b);
  return a.filter((x) => setB.has(x));
}

// Works for both async iterables (a DB cursor) and plain sync iterables (an
// array or a file generator): `await it.next()` resolves a sync result too.
function getIterator(streamLike) {
  if (streamLike == null) throw new Error('mergeJoinReconcile: null stream');
  if (typeof streamLike[Symbol.asyncIterator] === 'function') {
    return streamLike[Symbol.asyncIterator]();
  }
  if (typeof streamLike[Symbol.iterator] === 'function') {
    return streamLike[Symbol.iterator]();
  }
  throw new Error('mergeJoinReconcile: stream is not iterable');
}

export async function mergeJoinReconcile(source, target, options = {}) {
  const t0 = Date.now();
  const opts = {
    trimStrings: options.trimStrings || false,
    caseInsensitive: options.caseInsensitive || false,
    treatEmptyStringAsNull: options.treatEmptyStringAsNull || false,
  };
  const colTypes = options.colTypes || {};
  const atol = options.atol;
  const rtol = options.rtol;

  const srcCols = source.columns();
  const tgtCols = target.columns();
  const common = intersect(srcCols, tgtCols);
  const onlySource = srcCols.filter((c) => !tgtCols.includes(c));
  const onlyTarget = tgtCols.filter((c) => !srcCols.includes(c));
  const excluded = new Set(options.excludeColumns || []);
  const compareCols = common.filter((c) => !excluded.has(c));

  // --- schema drift (first-class) --- identical contract to the in-memory engine
  const schema = options.schemaDrift === false
    ? null
    : diffSchema(srcCols, tgtCols, {
        srcTypes: options.sourceColTypes || {},
        tgtTypes: colTypes,
        excludeColumns: options.excludeColumns || [],
      });

  const keyCols = options.key && options.key.length ? options.key.slice() : null;
  if (!keyCols) {
    // A merge-join requires an ordering key. Keyless set-equality is the
    // in-memory engine's job; refuse rather than silently give a wrong answer.
    throw new Error('mergeJoinReconcile requires a key (streams are merged on it). Use reconcile() for keyless comparison.');
  }
  const approxCols = compareCols.filter((c) => isApproxType(colTypes[c]));

  // Sample plan from the supplied row-count hint (cheap COUNT(*) in production).
  const rowCountHint = options.rowCount;
  const plan = planSample(rowCountHint == null ? 0 : rowCountHint, {
    fullDiffThreshold: options.fullDiffThreshold,
    targetSampleRows: options.targetSampleRows,
    modulus: options.modulus,
  });
  // With no hint we cannot justify sampling; force full coverage.
  const effectivePlan = rowCountHint == null ? { ...plan, mode: 'full' } : plan;
  const sampleAll = effectivePlan.mode === 'full';

  const accS = createAccumulator(compareCols, colTypes, opts);
  const accT = createAccumulator(compareCols, colTypes, opts);

  // --- richer rules: deterministic assertions, fed INLINE during the one pass ---
  // The streaming engine never re-scans, so per-row rules (row/aggregate/
  // referential-integrity/uniqueness) are fed as rows are consumed, and
  // column_compare profiles are fed the aligned pair at match time. A
  // referential-integrity rule must therefore use an explicit reference value
  // list here (a source-column reference would need a prior full scan, which the
  // single-pass stream cannot provide — the in-memory engine supports that form).
  const assertionSpecs = normalizeAssertions({ assertions: options.assertions, columnRules: options.columnRules });
  const assertionEval = assertionSpecs.length
    ? createAssertionEvaluator(assertionSpecs, { colTypes, opts, atol, rtol, keyColumns: keyCols, cap: EXEMPLAR_CAP })
    : null;

  const itS = getIterator(source.rows());
  const itT = getIterator(target.rows());

  let matched = 0;
  let mismatched = 0;
  let missingInTarget = 0;
  let extraInTarget = 0;
  let toleranceMismatched = 0;
  const diagnose = options.diagnose !== false;
  const diagnoser = diagnose
    ? createDiagnoser({ cap: options.diagnoseCap || 50, columns: compareCols, colTypes, opts, atol, rtol })
    : null;
  let divergentKeys = 0;
  let srcRows = 0;
  let tgtRows = 0;
  let srcSampled = 0;
  let tgtSampled = 0;
  let srcDupKeys = 0;
  let tgtDupKeys = 0;
  let hashedColumns = null;
  let toleranceColumns = null;
  let outOfOrder = 0; // streams not actually sorted -> result not trustworthy

  const mismatchExemplars = [];
  const missingExemplars = [];
  const extraExemplars = [];
  const toleranceExemplars = [];

  // Consume a row from a side: feed its accumulator, count it, detect adjacent
  // duplicate keys and out-of-order arrivals against the previous record.
  const sideState = {
    s: { prev: null },
    t: { prev: null },
  };
  function consume(side, rec) {
    if (side === 's') { accS.add(rec); srcRows++; if (assertionEval) assertionEval.addSource(rec); }
    else { accT.add(rec); tgtRows++; if (assertionEval) assertionEval.addTarget(rec); }
    const st = sideState[side];
    if (st.prev !== null) {
      const ord = compareKeys(st.prev, rec, keyCols, colTypes, opts);
      if (ord > 0) outOfOrder++;
      else if (ord === 0) { if (side === 's') srcDupKeys++; else tgtDupKeys++; }
    }
    st.prev = rec;
  }

  const inSample = (rec) => sampleAll || shouldSample(rowKey(rec, keyCols, colTypes, opts), effectivePlan);

  function hashOf(rec) {
    const { hash, hashedColumns: hc, toleranceColumns: tc } = rowHash(rec, compareCols, colTypes, opts);
    if (hashedColumns === null) { hashedColumns = hc; toleranceColumns = tc; }
    return hash;
  }

  function recordMatch(rs, rt) {
    const hashMismatch = hashOf(rs) !== hashOf(rt);
    if (!hashMismatch) matched++;
    else {
      mismatched++;
      if (mismatchExemplars.length < EXEMPLAR_CAP) mismatchExemplars.push({ key: keyLabel(rs, keyCols) });
    }
    let tolNotOk = false;
    if (approxCols.length) {
      const tol = compareApproxRecord(rs, rt, approxCols, { atol, rtol });
      if (!tol.ok) {
        tolNotOk = true;
        toleranceMismatched++;
        if (toleranceExemplars.length < EXEMPLAR_CAP) toleranceExemplars.push({ key: keyLabel(rs, keyCols), mismatches: tol.mismatches });
      }
    }
    if (hashMismatch || tolNotOk) {
      divergentKeys++;
      if (diagnoser) diagnoser.add(keyLabel(rs, keyCols), rs, rt);
    }
  }

  let s = await itS.next();
  let t = await itT.next();
  while (!s.done && !t.done) {
    const rs = s.value;
    const rt = t.value;
    const cmp = compareKeys(rs, rt, keyCols, colTypes, opts);
    if (cmp === 0) {
      consume('s', rs);
      consume('t', rt);
      if (assertionEval && assertionEval.anyNeedsPair) assertionEval.addPair(keyLabel(rs, keyCols), rs, rt);
      if (inSample(rs)) { srcSampled++; tgtSampled++; recordMatch(rs, rt); }
      s = await itS.next();
      t = await itT.next();
    } else if (cmp < 0) {
      // source key strictly precedes target key -> it cannot appear later.
      consume('s', rs);
      if (assertionEval && assertionEval.anyNeedsPair) assertionEval.addPair(keyLabel(rs, keyCols), rs, null);
      if (inSample(rs)) {
        srcSampled++;
        missingInTarget++;
        if (missingExemplars.length < EXEMPLAR_CAP) missingExemplars.push(keyLabel(rs, keyCols));
      }
      s = await itS.next();
    } else {
      consume('t', rt);
      if (assertionEval && assertionEval.anyNeedsPair) assertionEval.addPair(keyLabel(rt, keyCols), null, rt);
      if (inSample(rt)) {
        tgtSampled++;
        extraInTarget++;
        if (extraExemplars.length < EXEMPLAR_CAP) extraExemplars.push(keyLabel(rt, keyCols));
      }
      t = await itT.next();
    }
  }
  // Drain whichever side remains.
  while (!s.done) {
    const rs = s.value;
    consume('s', rs);
    if (assertionEval && assertionEval.anyNeedsPair) assertionEval.addPair(keyLabel(rs, keyCols), rs, null);
    if (inSample(rs)) {
      srcSampled++;
      missingInTarget++;
      if (missingExemplars.length < EXEMPLAR_CAP) missingExemplars.push(keyLabel(rs, keyCols));
    }
    s = await itS.next();
  }
  while (!t.done) {
    const rt = t.value;
    consume('t', rt);
    if (assertionEval && assertionEval.anyNeedsPair) assertionEval.addPair(keyLabel(rt, keyCols), null, rt);
    if (inSample(rt)) {
      tgtSampled++;
      extraInTarget++;
      if (extraExemplars.length < EXEMPLAR_CAP) extraExemplars.push(keyLabel(rt, keyCols));
    }
    t = await itT.next();
  }

  const srcAgg = accS.finalize();
  const tgtAgg = accT.finalize();
  const aggregateResult = compareAggregates(srcAgg, tgtAgg, { floatAtol: atol, floatRtol: rtol });
  const assertions = assertionEval ? assertionEval.finalize() : null;

  const keyedClean = mismatched === 0 && missingInTarget === 0 && extraInTarget === 0;
  const toleranceClean = toleranceMismatched === 0;
  const aggregateClean = aggregateResult.ok;
  const dupKeyWarn = srcDupKeys > 0 || tgtDupKeys > 0;
  const orderBroken = outOfOrder > 0;

  let verdict;
  if (orderBroken || !aggregateClean || !keyedClean || !toleranceClean) {
    verdict = 'FAIL';
  } else if (dupKeyWarn || aggregateResult.checks.some((c) => c.verdict === 'WARN')) {
    verdict = 'WARN';
  } else {
    verdict = 'PASS';
  }
  // schema drift and failed assertions can only RAISE the verdict, never lower it.
  verdict = escalateVerdict(verdict, schema ? schema.drift : [], assertions ? assertions.findings : []);

  const coverage = sampleAll
    ? {
        mode: 'full',
        rate: 1,
        note: rowCountHint == null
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

  return {
    meta: {
      generatedAt: options.now || new Date().toISOString(),
      tool: 'verification-harness',
      version: '0.1.0',
      engine: 'streaming-merge-join',
      source: source.name,
      target: target.name,
      tableLabel: options.tableLabel || null,
    },
    verdict,
    summary: {
      rowCount: { source: srcRows, target: tgtRows, match: srcRows === tgtRows },
      keyMode: 'keyed',
      keyColumns: keyCols,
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
      outOfOrder,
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
    diagnosis: diagnoser ? diagnoser.finalize(divergentKeys) : null,
    schema,
    assertions,
    config: {
      fullDiffThreshold: effectivePlan.threshold,
      sampleModulus: effectivePlan.modulus,
      sampleBand: effectivePlan.band,
      targetSampleRows: options.targetSampleRows || null,
      rowCountHint: rowCountHint ?? null,
      trimStrings: opts.trimStrings,
      caseInsensitive: opts.caseInsensitive,
      treatEmptyStringAsNull: opts.treatEmptyStringAsNull,
    },
    // Opt-in only (default off): the raw per-side aggregate finalize outputs, so
    // a partitioned run can MERGE partitions into a byte-identical single-pass
    // aggregate. Off by default so the normal result shape — and its
    // evidenceHash — is exactly as before. The partition runner turns it on for
    // the intermediate per-partition results and strips it from the final merge.
    ...(options.includeAggregateState
      ? { aggregateState: { source: srcAgg, target: tgtAgg, divergentKeys } }
      : {}),
    timings: { totalMs: Date.now() - t0 },
  };
}

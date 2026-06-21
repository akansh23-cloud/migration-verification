// assertions.js
// Richer, DECLARATIVE rule types beyond column-type tolerance — evaluated by
// deterministic code only. No model, no heuristic ever decides pass/fail; every
// rule is a pure function of the rows and the rule's own parameters, and every
// rule is expressed as data (a JSON spec), never as executable code, so a
// hostile or malformed rule can do nothing but be evaluated or rejected.
//
// Supported rule types (each tested for pass / fail / severity):
//   * column_compare        — per-column equality/tolerance PROFILE. Override how
//                             one column is compared: exact (default) or a custom
//                             absolute+relative tolerance. Reported as a per-key
//                             out-of-profile finding.
//   * referential_integrity — every non-null value of a target column must be a
//                             member of a reference value set (a provided list,
//                             or — in the in-memory engine — a column of the
//                             source). A miss is a broken foreign key.
//   * unique                — the asserted column(s) must be unique on a side
//                             (optionally allowing up to maxDuplicates).
//   * cardinality           — the distinct count of the asserted column(s) on a
//                             side must lie within [min, max].
//   * row_assertion         — a per-row business rule: a comparison op on one
//                             column (>=, <=, >, <, ==, !=, in, not_null, matches).
//   * aggregate_assertion   — a bound on an aggregate of one column on a side
//                             (sum/min/max/count/nonnull) via a comparison op.
//
// DETERMINISM + PARTITIONS. Each rule is an accumulator (addSource/addTarget),
// so it works inline in the single streaming pass AND over the in-memory scans.
// Counts are additive and exemplars are concatenated in key order and capped, so
// a partitioned run merges to the same finding as a single pass for the rules
// whose state is associative over disjoint key ranges — every rule here except
// distinct-count on a NON-key column (a value can straddle a partition boundary,
// so distinct counts are not additive there). `partitionSafe` flags which rules
// merge exactly; the partition runner relies on it.

import { canonicalField, canonicalDecimal } from './canonical.js';
import { compareApprox } from './tolerance.js';
import { rowKey } from './rowhash.js';
import { keyLabel } from './keyorder.js';

const SEV = { critical: 'critical', high: 'high', medium: 'medium', low: 'low', cosmetic: 'cosmetic' };

// Canonical equality of two raw values under the run's normalisation options.
function canonEqual(a, b, colType, opts) {
  const fa = canonicalField(a, colType, opts);
  const fb = canonicalField(b, colType, opts);
  return fa.tag === fb.tag && fa.bytes.equals(fb.bytes);
}

function asNumber(v) {
  if (v === null || v === undefined || v === '') return null;
  const d = canonicalDecimal(String(v));
  if (d !== null) return Number(d);
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// The human-readable message for a finding, derived PURELY from its structured
// fields. This is the single source of truth for phrasing, used by every rule's
// finalize() AND by the partition merge (which recomputes the numeric fields and
// must regenerate the prose from them) — so a partitioned run's message is a
// deterministic function of the merged numbers, identical to a single pass.
export function renderAssertionMessage(f) {
  const cols = Array.isArray(f.columns) ? f.columns.join(', ') : (f.column || '');
  switch (f.type) {
    case 'ASSERTION_COLUMN_COMPARE':
      return f.ok
        ? `Column "${f.column}" matches under the ${f.subtype} profile.`
        : `Column "${f.column}" has ${f.violations} value(s) outside the ${f.subtype} profile${f.subtype === 'tolerance' ? ` (atol=${f.atol ?? 1e-6}, rtol=${f.rtol ?? 1e-9})` : ''}.`;
    case 'ASSERTION_ROW':
      return f.ok
        ? `Row assertion "${f.name}" holds for all ${f.evaluated} ${f.side} rows.`
        : `Row assertion "${f.name}" failed on ${f.violations} of ${f.evaluated} ${f.side} rows.`;
    case 'ASSERTION_REFERENTIAL_INTEGRITY':
      return f.ok
        ? `All ${f.checked} non-null ${f.side} value(s) of (${cols}) resolve to the reference set.`
        : `${f.violations} of ${f.checked} ${f.side} value(s) of (${cols}) are not in the reference set (broken foreign key).`;
    case 'ASSERTION_UNIQUE':
      return f.ok
        ? `(${cols}) is unique on ${f.side}${f.maxDuplicates ? ` within the allowed ${f.maxDuplicates} duplicate(s)` : ''}.`
        : `(${cols}) is NOT unique on ${f.side}: ${f.duplicateValues} value(s) repeat (${f.violations} extra row(s)).`;
    case 'ASSERTION_CARDINALITY':
      return f.ok
        ? `Distinct count of (${cols}) on ${f.side} is ${f.distinct}, within [${f.min ?? '-∞'}, ${f.max ?? '∞'}].`
        : `Distinct count of (${cols}) on ${f.side} is ${f.distinct}, outside [${f.min ?? '-∞'}, ${f.max ?? '∞'}].`;
    case 'ASSERTION_AGGREGATE':
      return f.ok
        ? `${f.agg.toUpperCase()}(${f.column}) on ${f.side} = ${f.actual} satisfies ${f.op} ${f.bound}.`
        : `${f.agg.toUpperCase()}(${f.column}) on ${f.side} = ${f.actual} violates ${f.op} ${f.bound}.`;
    default:
      return f.message || '';
  }
}

// --- individual rule accumulators ------------------------------------------
// Each returns { addSource(row), addTarget(row), finalize(): finding|null,
//   partitionSafe, mergeState?, applyMerge? }. A finding is
//   { type, subtype, column|columns, side, severity, ok, violations, message, exemplars }.

function colsOf(spec) {
  if (Array.isArray(spec.columns) && spec.columns.length) return spec.columns.slice();
  if (spec.column) return [spec.column];
  return [];
}
function valueKey(row, cols, colTypes, opts) {
  // a stable, canonical compound value-key for uniqueness/RI/cardinality
  return rowKey(row, cols, colTypes, opts);
}

function makeColumnCompare(spec, ctx) {
  const { colTypes, opts, atol, rtol, keyColumns, cap } = ctx;
  const column = spec.column;
  const mode = spec.compare === 'tolerance' ? 'tolerance' : 'exact';
  const a = spec.atol ?? atol;
  const r = spec.rtol ?? rtol;
  const severity = spec.severity || SEV.high;
  // column_compare needs BOTH rows for a key; it is fed the aligned pair by the
  // engine via addPair (see evaluateAssertions / streaming hook).
  let violations = 0;
  const exemplars = [];
  return {
    kind: 'column_compare',
    needsPair: true,
    addPair(key, srcRow, tgtRow) {
      const sv = srcRow ? srcRow[column] : null;
      const tv = tgtRow ? tgtRow[column] : null;
      let ok;
      if (mode === 'tolerance') ok = compareApprox(sv, tv, { atol: a, rtol: r }).ok;
      else ok = canonEqual(sv, tv, colTypes[column], opts);
      if (!ok) {
        violations++;
        if (exemplars.length < cap) exemplars.push({ key, column, source: sv ?? null, target: tv ?? null });
      }
    },
    finalize() {
      const f = {
        type: 'ASSERTION_COLUMN_COMPARE', subtype: mode, column, side: 'both', severity,
        ok: violations === 0, violations,
        atol: mode === 'tolerance' ? (a ?? 1e-6) : undefined,
        rtol: mode === 'tolerance' ? (r ?? 1e-9) : undefined,
        exemplars,
      };
      f.message = renderAssertionMessage(f);
      return f;
    },
    partitionSafe: true,
  };
}

function makeRowAssertion(spec, ctx) {
  const { keyColumns, colTypes, opts, cap } = ctx;
  const side = spec.side === 'source' ? 'source' : 'target';
  const column = spec.column;
  const op = String(spec.op || '').toLowerCase();
  const value = spec.value;
  const severity = spec.severity || SEV.high;
  const name = spec.name || `${column} ${op}${value !== undefined ? ' ' + JSON.stringify(value) : ''}`;
  const inSet = op === 'in' || op === 'not_in' ? new Set((Array.isArray(value) ? value : [value]).map((x) => String(x))) : null;
  const re = op === 'matches' ? new RegExp(String(value)) : null;
  let violations = 0;
  let evaluated = 0;
  const exemplars = [];
  function evalRow(row) {
    evaluated++;
    const raw = row ? row[column] : null;
    let pass;
    switch (op) {
      case 'not_null': pass = raw !== null && raw !== undefined && String(raw) !== ''; break;
      case 'is_null': pass = raw === null || raw === undefined || String(raw) === ''; break;
      case 'in': pass = inSet.has(String(raw)); break;
      case 'not_in': pass = !inSet.has(String(raw)); break;
      case 'matches': pass = raw != null && re.test(String(raw)); break;
      case '==': case 'eq': pass = canonEqual(raw, value, colTypes[column], opts); break;
      case '!=': case 'ne': pass = !canonEqual(raw, value, colTypes[column], opts); break;
      case '>': case 'gt': case '>=': case 'gte': case '<': case 'lt': case '<=': case 'lte': {
        const n = asNumber(raw); const v = asNumber(value);
        if (n === null || v === null) { pass = false; break; }
        pass = (op === '>' || op === 'gt') ? n > v
          : (op === '>=' || op === 'gte') ? n >= v
          : (op === '<' || op === 'lt') ? n < v
          : n <= v;
        break;
      }
      default: pass = true; // unknown op: do not invent a failure
    }
    if (!pass) {
      violations++;
      if (exemplars.length < cap) exemplars.push({ key: keyLabel(row, keyColumns), column, value: raw ?? null });
    }
  }
  return {
    kind: 'row_assertion',
    addSource(row) { if (side === 'source') evalRow(row); },
    addTarget(row) { if (side === 'target') evalRow(row); },
    finalize() {
      const f = {
        type: 'ASSERTION_ROW', subtype: op, column, side, severity,
        ok: violations === 0, violations, evaluated, name,
        exemplars,
      };
      f.message = renderAssertionMessage(f);
      return f;
    },
    partitionSafe: true,
  };
}

function makeReferentialIntegrity(spec, ctx) {
  const { keyColumns, colTypes, opts, cap } = ctx;
  const side = spec.side === 'source' ? 'source' : 'target';
  const cols = colsOf(spec);
  const severity = spec.severity || SEV.high;
  // Reference set: an explicit value list (streaming-safe), or — only meaningful
  // in the in-memory engine — a column of the source provided via spec.reference.values
  // (the caller materialises it). We canonicalise each reference value the same
  // way so "1" and 1 align.
  const refCols = (spec.reference && Array.isArray(spec.reference.columns) && spec.reference.columns.length)
    ? spec.reference.columns : cols;
  const refSet = new Set();
  for (const v of (spec.reference?.values || [])) {
    // each reference entry may be a scalar (single col) or an object/array (compound)
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      refSet.add(valueKey(v, refCols, colTypes, opts));
    } else if (Array.isArray(v)) {
      const obj = {}; refCols.forEach((c, i) => { obj[c] = v[i]; });
      refSet.add(valueKey(obj, refCols, colTypes, opts));
    } else {
      const obj = {}; obj[refCols[0]] = v;
      refSet.add(valueKey(obj, refCols, colTypes, opts));
    }
  }
  let violations = 0;
  let checked = 0;
  const exemplars = [];
  function check(row) {
    // null FK is allowed (open ended); only non-null values must resolve.
    const allNull = cols.every((c) => { const x = row ? row[c] : null; return x === null || x === undefined || String(x) === ''; });
    if (allNull) return;
    checked++;
    const k = valueKey(row, cols, colTypes, opts);
    if (!refSet.has(k)) {
      violations++;
      if (exemplars.length < cap) exemplars.push({ key: keyLabel(row, keyColumns), columns: cols, value: cols.map((c) => row[c]) });
    }
  }
  return {
    kind: 'referential_integrity',
    addSource(row) { if (side === 'source') check(row); },
    addTarget(row) { if (side === 'target') check(row); },
    finalize() {
      const f = {
        type: 'ASSERTION_REFERENTIAL_INTEGRITY', subtype: cols.join('+'), columns: cols, side, severity,
        ok: violations === 0, violations, checked,
        exemplars,
      };
      f.message = renderAssertionMessage(f);
      return f;
    },
    partitionSafe: true, // membership test is row-local; reference set is global
  };
}

function makeUnique(spec, ctx) {
  const { keyColumns, colTypes, opts, cap } = ctx;
  const side = spec.side === 'source' ? 'source' : 'target';
  const cols = colsOf(spec);
  const maxDuplicates = Number(spec.maxDuplicates || 0);
  const severity = spec.severity || SEV.high;
  // distinct counting requires retaining seen value-keys. Bounded by distinct
  // cardinality of the column on the side. Partition-safe ONLY when the asserted
  // columns equal the partition key (a value cannot then straddle a partition).
  const counts = new Map();
  const dupExemplars = [];
  function obs(row) {
    const k = valueKey(row, cols, colTypes, opts);
    const n = (counts.get(k) || 0) + 1;
    counts.set(k, n);
    if (n === 2 && dupExemplars.length < cap) dupExemplars.push({ key: keyLabel(row, keyColumns), columns: cols });
  }
  const sameAsKey = keyColumns && cols.length === keyColumns.length && cols.every((c, i) => c === keyColumns[i]);
  return {
    kind: 'unique',
    addSource(row) { if (side === 'source') obs(row); },
    addTarget(row) { if (side === 'target') obs(row); },
    finalize() {
      let duplicateValues = 0;
      let extraRows = 0;
      for (const n of counts.values()) if (n > 1) { duplicateValues++; extraRows += (n - 1); }
      const ok = extraRows <= maxDuplicates;
      const f = {
        type: 'ASSERTION_UNIQUE', subtype: cols.join('+'), columns: cols, side, severity,
        ok, violations: ok ? 0 : extraRows, duplicateValues, distinct: counts.size,
        maxDuplicates: maxDuplicates || undefined,
        exemplars: dupExemplars,
      };
      f.message = renderAssertionMessage(f);
      return f;
    },
    partitionSafe: sameAsKey,
  };
}

function makeCardinality(spec, ctx) {
  const { colTypes, opts, keyColumns } = ctx;
  const side = spec.side === 'source' ? 'source' : 'target';
  const cols = colsOf(spec);
  const min = spec.min ?? null;
  const max = spec.max ?? null;
  const severity = spec.severity || SEV.medium;
  const seen = new Set();
  function obs(row) { seen.add(valueKey(row, cols, colTypes, opts)); }
  const sameAsKey = keyColumns && cols.length === keyColumns.length && cols.every((c, i) => c === keyColumns[i]);
  return {
    kind: 'cardinality',
    addSource(row) { if (side === 'source') obs(row); },
    addTarget(row) { if (side === 'target') obs(row); },
    finalize() {
      const distinct = seen.size;
      const okMin = min === null || distinct >= min;
      const okMax = max === null || distinct <= max;
      const ok = okMin && okMax;
      const f = {
        type: 'ASSERTION_CARDINALITY', subtype: cols.join('+'), columns: cols, side, severity,
        ok, violations: ok ? 0 : 1, distinct, min, max,
        exemplars: [],
      };
      f.message = renderAssertionMessage(f);
      return f;
    },
    partitionSafe: sameAsKey,
  };
}

function makeAggregateAssertion(spec, ctx) {
  const { colTypes, opts } = ctx;
  const side = spec.side === 'source' ? 'source' : 'target';
  const column = spec.column;
  const agg = String(spec.agg || 'sum').toLowerCase();
  const op = String(spec.op || '<=').toLowerCase();
  const bound = asNumber(spec.value);
  const severity = spec.severity || SEV.high;
  // exact streaming accumulation (scaled BigInt for sum to stay order-free)
  const SUM_SCALE = 12, SUM_POW = 10n ** BigInt(SUM_SCALE);
  let sumScaled = 0n, count = 0, nonNull = 0, min = null, max = null;
  function obs(row) {
    count++;
    const raw = row ? row[column] : null;
    const isNull = raw === null || raw === undefined || String(raw) === '';
    if (isNull) return;
    nonNull++;
    const dec = canonicalDecimal(String(raw));
    if (dec !== null) {
      const neg = dec.startsWith('-'); const body = neg ? dec.slice(1) : dec;
      const [int, frac = ''] = body.split('.');
      const fr = frac.slice(0, SUM_SCALE).padEnd(SUM_SCALE, '0');
      try { const s = BigInt(int) * SUM_POW + BigInt(fr || '0'); sumScaled += neg ? -s : s; } catch { /* skip */ }
      const n = Number(dec);
      if (Number.isFinite(n)) { min = min === null ? n : Math.min(min, n); max = max === null ? n : Math.max(max, n); }
    }
  }
  function sumNumber() {
    const neg = sumScaled < 0n; let v = neg ? -sumScaled : sumScaled;
    const int = v / SUM_POW; const frac = (v % SUM_POW).toString().padStart(SUM_SCALE, '0').replace(/0+$/, '');
    return Number((neg ? '-' : '') + int.toString() + (frac ? '.' + frac : ''));
  }
  function cmp(actual) {
    if (actual === null || bound === null) return false;
    switch (op) {
      case '>': case 'gt': return actual > bound;
      case '>=': case 'gte': return actual >= bound;
      case '<': case 'lt': return actual < bound;
      case '<=': case 'lte': return actual <= bound;
      case '==': case 'eq': return actual === bound;
      case '!=': case 'ne': return actual !== bound;
      default: return true;
    }
  }
  return {
    kind: 'aggregate_assertion',
    addSource(row) { if (side === 'source') obs(row); },
    addTarget(row) { if (side === 'target') obs(row); },
    finalize() {
      const actual = agg === 'sum' ? sumNumber()
        : agg === 'count' ? count
        : agg === 'nonnull' ? nonNull
        : agg === 'min' ? min
        : agg === 'max' ? max
        : null;
      const ok = cmp(actual);
      const f = {
        type: 'ASSERTION_AGGREGATE', subtype: `${agg} ${op}`, column, side, severity,
        ok, violations: ok ? 0 : 1, actual, agg, op, bound: spec.value ?? null,
        exemplars: [],
      };
      f.message = renderAssertionMessage(f);
      return f;
    },
    partitionSafe: true,
  };
}

const FACTORIES = {
  column_compare: makeColumnCompare,
  referential_integrity: makeReferentialIntegrity,
  ri: makeReferentialIntegrity,
  foreign_key: makeReferentialIntegrity,
  unique: makeUnique,
  uniqueness: makeUnique,
  cardinality: makeCardinality,
  row_assertion: makeRowAssertion,
  business: makeRowAssertion,
  aggregate_assertion: makeAggregateAssertion,
  aggregate: makeAggregateAssertion,
};

// Normalise a rules object into a flat spec list. `columnRules` is sugar for a
// set of column_compare rules: { col: { compare:'tolerance', atol, rtol } }.
export function normalizeAssertions({ assertions = [], columnRules = {} } = {}) {
  const list = [];
  for (const [column, prof] of Object.entries(columnRules || {})) {
    list.push({ type: 'column_compare', column, ...prof });
  }
  for (const a of assertions || []) if (a && a.type) list.push(a);
  return list;
}

// Build the evaluator (accumulator set) for a normalised spec list. Used inline
// by the streaming engine and (fed from full scans) by the in-memory engine.
export function createAssertionEvaluator(specList, ctx) {
  const rules = [];
  for (const spec of specList) {
    const f = FACTORIES[String(spec.type).toLowerCase()];
    if (!f) continue; // unknown rule type: ignored (never a fabricated failure)
    rules.push({ spec, acc: f(spec, ctx) });
  }
  return {
    isEmpty: rules.length === 0,
    addSource(row) { for (const r of rules) r.acc.addSource?.(row); },
    addTarget(row) { for (const r of rules) r.acc.addTarget?.(row); },
    addPair(key, srcRow, tgtRow) { for (const r of rules) r.acc.addPair?.(key, srcRow, tgtRow); },
    anyNeedsPair: rules.some((r) => r.acc.needsPair),
    finalize() {
      const findings = rules.map((r) => r.acc.finalize());
      const failed = findings.filter((f) => !f.ok).length;
      return {
        ok: failed === 0,
        evaluated: findings.length,
        failed,
        partitionSafe: rules.every((r) => r.acc.partitionSafe !== false),
        findings,
      };
    },
  };
}

// Convenience used by the in-memory engine: build the evaluator and feed it from
// full scans of source/target (both re-iterable), then finalize. Returns null
// when no rules are configured (keeps the result block absent for legacy runs).
export function evaluateAssertions({ assertions, columnRules, source, target, keyColumns, colTypes = {}, opts = {}, atol, rtol, cap = 20 } = {}) {
  const specList = normalizeAssertions({ assertions, columnRules });
  if (!specList.length) return null;
  const ctx = { colTypes, opts, atol, rtol, keyColumns: keyColumns || [], cap };
  const ev = createAssertionEvaluator(specList, ctx);
  if (ev.isEmpty) return null;

  // single side scans
  for (const row of source.rows()) ev.addSource(row);
  for (const row of target.rows()) ev.addTarget(row);

  // pair scans for column_compare (key-aligned). Build a source map by key, then
  // walk the target. This is the in-memory engine, so both are re-iterable.
  if (ev.anyNeedsPair) {
    const srcByKey = new Map();
    for (const row of source.rows()) srcByKey.set(rowKey(row, keyColumns || [], colTypes, opts), row);
    const seen = new Set();
    for (const row of target.rows()) {
      const k = rowKey(row, keyColumns || [], colTypes, opts);
      seen.add(k);
      ev.addPair(keyLabel(row, keyColumns || []), srcByKey.get(k) || null, row);
    }
    // keys present only in source still get a pair (target side null)
    for (const [k, row] of srcByKey) if (!seen.has(k)) ev.addPair(keyLabel(row, keyColumns || []), row, null);
  }

  return ev.finalize();
}

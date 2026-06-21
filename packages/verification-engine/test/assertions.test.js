// assertions.test.js — richer, declarative, deterministic rule types.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcile } from '../src/reconcile.js';
import { mergeJoinReconcile } from '../src/mergejoin.js';
import { arraySource } from '../src/rowsource.js';
import { sortByKey } from '../src/keyorder.js';
import { evaluateAssertions } from '../src/assertions.js';

const TYPES = { id: 'NUMBER(10)', name: 'VARCHAR(20)', amt: 'NUMBER(12,2)', score: 'FLOAT', dept: 'VARCHAR(10)' };
const COLS = ['id', 'name', 'amt', 'score', 'dept'];
const KEY = ['id'];

function mk(n, mut) {
  const out = [];
  for (let i = 1; i <= n; i++) out.push({ id: String(i), name: 'n' + i, amt: (i * 1.25).toFixed(2), score: i * 0.1, dept: 'd' + (i % 3) });
  if (mut) mut(out);
  return out;
}
const src = (d) => arraySource(d, COLS, 'src');
const tgt = (d) => arraySource(d, COLS, 'tgt');

function find(res, type) { return res.assertions.findings.find((f) => f.type === type); }

// ---------- column_compare profile ----------
test('column_compare: a tolerance profile lets an exact-numeric column drift within tol', () => {
  const s = mk(20);
  const t = mk(20, (r) => { r[3].amt = '5.000001'; }); // tiny drift on id=4
  const cfg = { key: KEY, colTypes: TYPES, columnRules: { amt: { compare: 'tolerance', atol: 1e-3, rtol: 0 } } };
  const r = reconcile(src(s), tgt(t), cfg);
  // amt now differs by 1e-6 which the row hash WOULD catch, but the profile says
  // compare amt with tolerance; the assertion passes.
  const cc = find(r, 'ASSERTION_COLUMN_COMPARE');
  assert.ok(cc.ok, JSON.stringify(cc));
});

test('column_compare: exact profile fails and localises the key + severity', () => {
  const s = mk(20);
  const t = mk(20, (r) => { r[5].name = 'CHANGED'; }); // id=6
  const r = reconcile(src(s), tgt(t), { key: KEY, colTypes: TYPES, assertions: [{ type: 'column_compare', column: 'name', compare: 'exact', severity: 'high' }] });
  const cc = find(r, 'ASSERTION_COLUMN_COMPARE');
  assert.equal(cc.ok, false);
  assert.equal(cc.violations, 1);
  assert.equal(cc.severity, 'high');
  assert.equal(cc.exemplars[0].key, 'id=6');
  assert.equal(r.verdict, 'FAIL');
});

// ---------- referential_integrity ----------
test('referential_integrity: a target FK value missing from the reference set fails', () => {
  const s = mk(10);
  const t = mk(10, (r) => { r[2].dept = 'GHOST'; }); // id=3 has an unknown dept
  const cfg = {
    key: KEY, colTypes: TYPES,
    assertions: [{ type: 'referential_integrity', column: 'dept', side: 'target', reference: { values: ['d0', 'd1', 'd2'] }, severity: 'high' }],
  };
  const r = reconcile(src(s), tgt(t), cfg);
  const ri = find(r, 'ASSERTION_REFERENTIAL_INTEGRITY');
  assert.equal(ri.ok, false);
  assert.equal(ri.violations, 1);
  assert.equal(ri.exemplars[0].key, 'id=3');
});

test('referential_integrity: all values present => pass; null FK is allowed', () => {
  const s = mk(10);
  const t = mk(10, (r) => { r[4].dept = ''; }); // null FK allowed
  const cfg = {
    key: KEY, colTypes: TYPES, treatEmptyStringAsNull: true,
    assertions: [{ type: 'referential_integrity', column: 'dept', side: 'target', reference: { values: ['d0', 'd1', 'd2'] } }],
  };
  const r = reconcile(src(s), tgt(t), cfg);
  assert.ok(find(r, 'ASSERTION_REFERENTIAL_INTEGRITY').ok);
});

// ---------- uniqueness ----------
test('unique: a duplicated key value fails with the extra-row count', () => {
  const s = mk(10);
  const t = mk(10); t.push({ id: '5', name: 'dup', amt: '0', score: 0, dept: 'd0' }); // id=5 twice
  const cfg = { key: KEY, colTypes: TYPES, assertions: [{ type: 'unique', columns: ['id'], side: 'target', severity: 'high' }] };
  // length differs so add a matching source row to isolate uniqueness from row-count
  const s2 = mk(10); s2.push({ id: '5', name: 'dup', amt: '0', score: 0, dept: 'd0' });
  const r = reconcile(src(s2), tgt(t), cfg);
  const u = find(r, 'ASSERTION_UNIQUE');
  assert.equal(u.ok, false);
  assert.equal(u.violations, 1); // one extra row
  assert.equal(u.duplicateValues, 1);
});

test('unique: unique column passes', () => {
  const d = mk(50);
  const r = reconcile(src(d), tgt(d.map((x) => ({ ...x }))), { key: KEY, colTypes: TYPES, assertions: [{ type: 'unique', columns: ['id'], side: 'target' }] });
  assert.ok(find(r, 'ASSERTION_UNIQUE').ok);
});

// ---------- cardinality ----------
test('cardinality: distinct count out of [min,max] fails (medium severity default)', () => {
  const d = mk(30); // dept has 3 distinct values
  const r = reconcile(src(d), tgt(d.map((x) => ({ ...x }))), { key: KEY, colTypes: TYPES, assertions: [{ type: 'cardinality', columns: ['dept'], side: 'target', min: 5, max: 10 }] });
  const c = find(r, 'ASSERTION_CARDINALITY');
  assert.equal(c.ok, false);
  assert.equal(c.distinct, 3);
  assert.equal(c.severity, 'medium');
});

test('cardinality: within bounds passes', () => {
  const d = mk(30);
  const r = reconcile(src(d), tgt(d.map((x) => ({ ...x }))), { key: KEY, colTypes: TYPES, assertions: [{ type: 'cardinality', columns: ['dept'], side: 'target', min: 1, max: 5 }] });
  assert.ok(find(r, 'ASSERTION_CARDINALITY').ok);
});

// ---------- row (business) assertion ----------
test('row_assertion: a >= bound flags negative values', () => {
  const s = mk(10);
  const t = mk(10, (r) => { r[7].amt = '-3.00'; }); // id=8 negative
  const r = reconcile(src(s), tgt(t), { key: KEY, colTypes: TYPES, assertions: [{ type: 'row_assertion', side: 'target', column: 'amt', op: '>=', value: 0, severity: 'critical', name: 'amt non-negative' }] });
  const ra = find(r, 'ASSERTION_ROW');
  assert.equal(ra.ok, false);
  assert.equal(ra.violations, 1);
  assert.equal(ra.severity, 'critical');
  assert.equal(ra.exemplars[0].key, 'id=8');
  assert.equal(r.verdict, 'FAIL');
});

test('row_assertion: not_null and matches ops', () => {
  const d = mk(10, (r) => { r[0].name = ''; });
  const r = reconcile(src(d), tgt(d.map((x) => ({ ...x }))), {
    key: KEY, colTypes: TYPES,
    assertions: [
      { type: 'row_assertion', side: 'target', column: 'name', op: 'not_null' },
      { type: 'row_assertion', side: 'target', column: 'dept', op: 'matches', value: '^d[0-9]$' },
    ],
  });
  const notNull = r.assertions.findings.find((f) => f.subtype === 'not_null');
  const matches = r.assertions.findings.find((f) => f.subtype === 'matches');
  assert.equal(notNull.ok, false); // one empty name
  assert.ok(matches.ok); // all depts match d[0-9]
});

// ---------- aggregate assertion ----------
test('aggregate_assertion: SUM bound pass/fail', () => {
  const d = mk(10); // amt sum = 1.25*(1+..+10) = 1.25*55 = 68.75
  const pass = reconcile(src(d), tgt(d.map((x) => ({ ...x }))), { key: KEY, colTypes: TYPES, assertions: [{ type: 'aggregate_assertion', side: 'target', column: 'amt', agg: 'sum', op: '<=', value: 100 }] });
  assert.ok(find(pass, 'ASSERTION_AGGREGATE').ok);
  const fail = reconcile(src(d), tgt(d.map((x) => ({ ...x }))), { key: KEY, colTypes: TYPES, assertions: [{ type: 'aggregate_assertion', side: 'target', column: 'amt', agg: 'sum', op: '<=', value: 50, severity: 'high' }] });
  const af = find(fail, 'ASSERTION_AGGREGATE');
  assert.equal(af.ok, false);
  assert.equal(af.actual, 68.75);
});

// ---------- streaming engine parity ----------
test('streaming engine evaluates row + aggregate assertions inline (same verdict)', async () => {
  const s = sortByKey(mk(40), KEY, TYPES);
  const t = sortByKey(mk(40, (r) => { r[10].amt = '-1.00'; }), KEY, TYPES);
  const cfg = { key: KEY, colTypes: TYPES, assertions: [{ type: 'row_assertion', side: 'target', column: 'amt', op: '>=', value: 0, severity: 'high' }] };
  const r = await mergeJoinReconcile(arraySource(s, COLS, 'src'), arraySource(t, COLS, 'tgt'), cfg);
  const ra = find(r, 'ASSERTION_ROW');
  assert.equal(ra.ok, false);
  assert.equal(ra.violations, 1);
  assert.equal(r.verdict, 'FAIL');
});

test('streaming engine evaluates a column_compare profile via aligned pairs', async () => {
  const s = sortByKey(mk(20), KEY, TYPES);
  const t = sortByKey(mk(20, (r) => { r[2].name = 'X'; }), KEY, TYPES);
  const cfg = { key: KEY, colTypes: TYPES, assertions: [{ type: 'column_compare', column: 'name', compare: 'exact', severity: 'high' }] };
  const r = await mergeJoinReconcile(arraySource(s, COLS, 'src'), arraySource(t, COLS, 'tgt'), cfg);
  const cc = find(r, 'ASSERTION_COLUMN_COMPARE');
  assert.equal(cc.ok, false);
  assert.equal(cc.violations, 1);
  assert.equal(cc.exemplars[0].key, 'id=3');
});

test('no assertions configured => result.assertions is null (legacy shape unchanged)', () => {
  const d = mk(10);
  const r = reconcile(src(d), tgt(d.map((x) => ({ ...x }))), { key: KEY, colTypes: TYPES });
  assert.equal(r.assertions, null);
});

test('evaluateAssertions returns null when no rules given', () => {
  const d = mk(5);
  assert.equal(evaluateAssertions({ source: src(d), target: tgt(d), keyColumns: KEY, colTypes: TYPES }), null);
});

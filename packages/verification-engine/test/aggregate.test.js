import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, compareAggregates } from '../src/aggregate.js';

const types = { id: 'NUMBER(10)', amt: 'NUMBER(12,2)', name: 'VARCHAR(40)', score: 'FLOAT' };
const cols = ['id', 'amt', 'name', 'score'];

const base = [
  { id: '1', amt: '10.00', name: 'alice', score: '1.5' },
  { id: '2', amt: '20.50', name: 'bob', score: '2.5' },
  { id: '3', amt: '5.25', name: 'carol', score: '3.5' },
];

test('identical data: aggregates match', () => {
  const a = aggregate(base, cols, types);
  const b = aggregate(base, cols, types);
  const r = compareAggregates(a, b);
  assert.ok(r.ok);
  assert.ok(r.rowCount.match);
});

test('exact SUM is computed without float error', () => {
  const a = aggregate(base, cols, types);
  assert.equal(a.columns.amt.sum, '35.75');
});

test('row count mismatch fails fast', () => {
  const a = aggregate(base, cols, types);
  const b = aggregate(base.slice(0, 2), cols, types);
  const r = compareAggregates(a, b);
  assert.ok(!r.ok);
  assert.ok(r.checks.find((c) => c.check === 'row_count' && c.verdict === 'FAIL'));
});

test('changed numeric value caught by SUM', () => {
  const tampered = base.map((r) => ({ ...r }));
  tampered[1].amt = '20.51';
  const a = aggregate(base, cols, types);
  const b = aggregate(tampered, cols, types);
  const r = compareAggregates(a, b);
  assert.ok(!r.ok);
  assert.ok(r.checks.find((c) => c.check === 'sum' && c.column === 'amt'));
});

test('value-set fingerprint is order-independent', () => {
  const shuffled = [base[2], base[0], base[1]];
  const a = aggregate(base, cols, types);
  const b = aggregate(shuffled, cols, types);
  const r = compareAggregates(a, b);
  assert.ok(r.ok, 'reordered identical data should reconcile');
});

test('changed string value caught by value-set fingerprint', () => {
  const tampered = base.map((r) => ({ ...r }));
  tampered[0].name = 'alicia';
  const a = aggregate(base, cols, types);
  const b = aggregate(tampered, cols, types);
  const r = compareAggregates(a, b);
  assert.ok(!r.ok);
  assert.ok(r.checks.find((c) => c.check === 'value_set' && c.column === 'name'));
});

test('approx-numeric SUM compared with tolerance', () => {
  const drifted = base.map((r) => ({ ...r }));
  drifted[0].score = '1.5000000001'; // sub-epsilon drift
  const a = aggregate(base, cols, types);
  const b = aggregate(drifted, cols, types);
  const r = compareAggregates(a, b, { floatAtol: 1e-6, floatRtol: 1e-9 });
  assert.ok(r.ok, 'tiny float drift within tolerance should pass');
});

test('non-null count mismatch caught', () => {
  const withNull = base.map((r) => ({ ...r }));
  withNull[0].name = '';
  const a = aggregate(base, cols, types);
  const b = aggregate(withNull, cols, types, { treatEmptyStringAsNull: true });
  const r = compareAggregates(a, b);
  assert.ok(!r.ok);
  assert.ok(r.checks.find((c) => c.check === 'non_null_count' && c.column === 'name'));
});

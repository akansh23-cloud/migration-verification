import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareApprox, compareApproxRecord } from '../src/tolerance.js';

test('within tolerance passes', () => {
  const r = compareApprox('1.0000001', '1.0000002', { atol: 1e-6, rtol: 1e-9 });
  assert.ok(r.ok);
});

test('beyond tolerance fails and reports diffs', () => {
  const r = compareApprox('1.0', '1.5', { atol: 1e-6, rtol: 1e-9 });
  assert.ok(!r.ok);
  assert.ok(r.absDiff > 0.4);
  assert.ok(r.relDiff > 0);
});

test('null alignment is exact', () => {
  assert.ok(compareApprox(null, null).ok);
  assert.ok(!compareApprox(null, '1.0').ok);
  assert.ok(!compareApprox('1.0', '').ok);
});

test('NaN only equals NaN', () => {
  assert.ok(compareApprox('nan', 'NaN').ok);
  assert.ok(!compareApprox('nan', '1.0').ok);
});

test('infinity matches same infinity only', () => {
  assert.ok(compareApprox('inf', 'Infinity').ok);
  assert.ok(!compareApprox('inf', '-inf').ok);
  assert.ok(!compareApprox('inf', '1e9').ok);
});

test('relative tolerance scales with magnitude', () => {
  // abs diff 1000 but relative diff 1e-6 against a billion -> within rtol
  const r = compareApprox('1000000000', '1000001000', { atol: 0, rtol: 1e-5 });
  assert.ok(r.ok);
});

test('record-level approx comparison collects offenders', () => {
  const src = { x: '1.0', y: '2.0' };
  const tgt = { x: '1.0', y: '9.0' };
  const r = compareApproxRecord(src, tgt, ['x', 'y'], { atol: 1e-6, rtol: 1e-9 });
  assert.ok(!r.ok);
  assert.equal(r.mismatches.length, 1);
  assert.equal(r.mismatches[0].column, 'y');
});

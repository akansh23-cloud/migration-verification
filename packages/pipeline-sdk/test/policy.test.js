// test/policy.test.js
// The pipeline GATE policy is pure and decides go/no-go from a verdict alone.
// These tests pin every (policy x verdict) cell so a change to the matrix is
// caught. The policy never computes a verdict — it only classifies one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateGate, normalizeFailOn, FAIL_ON } from '../src/policy.js';

test('normalizeFailOn: accepts the vocabulary (case-insensitive), rejects junk', () => {
  assert.deepEqual([...FAIL_ON], ['none', 'fail', 'warn']);
  assert.equal(normalizeFailOn('FAIL'), 'fail');
  assert.equal(normalizeFailOn(undefined), 'fail'); // default
  assert.throws(() => normalizeFailOn('block'), /fail-on must be one of/);
});

test('fail-on=fail (default): PASS/WARN proceed; FAIL/ERROR block', () => {
  assert.equal(evaluateGate('PASS', 'fail').pass, true);
  assert.equal(evaluateGate('WARN', 'fail').pass, true);
  assert.equal(evaluateGate('FAIL', 'fail').pass, false);
  assert.equal(evaluateGate('ERROR', 'fail').pass, false);
  // lowercase verdict is normalised
  assert.equal(evaluateGate('fail', 'fail').pass, false);
});

test('fail-on=warn: only a clean PASS proceeds', () => {
  assert.equal(evaluateGate('PASS', 'warn').pass, true);
  assert.equal(evaluateGate('WARN', 'warn').pass, false);
  assert.equal(evaluateGate('FAIL', 'warn').pass, false);
  assert.equal(evaluateGate('ERROR', 'warn').pass, false);
});

test('fail-on=none: report-only, every verdict (and a missing one) passes', () => {
  for (const v of ['PASS', 'WARN', 'FAIL', 'ERROR', null]) {
    assert.equal(evaluateGate(v, 'none').pass, true, `none should pass on ${v}`);
  }
});

test('a missing/unknown terminal verdict blocks under any ACTIVE policy', () => {
  assert.equal(evaluateGate(null, 'fail').pass, false);
  assert.equal(evaluateGate(null, 'warn').pass, false);
  assert.equal(evaluateGate(undefined, 'fail').pass, false);
});

test('the decision carries a human-readable reason and the normalised policy/verdict', () => {
  const g = evaluateGate('FAIL', 'fail');
  assert.equal(g.failOn, 'fail');
  assert.equal(g.verdict, 'FAIL');
  assert.match(g.reason, /FAIL/);
  assert.match(g.reason, /fail-on=fail/);
});

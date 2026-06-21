// connector-util.test.js — the one piece of connector behaviour testable
// without a live warehouse: the column-name transform.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRowTransform } from '../src/connectors/util.js';

test('lower-cases column names by default (Snowflake-style upper-case input)', () => {
  const t = makeRowTransform();
  assert.deepEqual(t({ ID: 1, ACCOUNT_NO: 'A' }), { id: 1, account_no: 'A' });
});

test('passthrough when lowerCaseColumns is false', () => {
  const t = makeRowTransform({ lowerCaseColumns: false });
  const row = { Id: 1, Mixed: 'x' };
  assert.deepEqual(t(row), { Id: 1, Mixed: 'x' });
});

test('a custom rowTransform wins over casing', () => {
  const t = makeRowTransform({ rowTransform: (r) => ({ key: r.ID, val: r.V }) });
  assert.deepEqual(t({ ID: 7, V: 'z' }), { key: 7, val: 'z' });
});

test('values are preserved unchanged while keys are folded', () => {
  const t = makeRowTransform();
  const out = t({ AMT: '12.50', TS: '2026-01-01 00:00:00.000' });
  assert.equal(out.amt, '12.50');
  assert.equal(out.ts, '2026-01-01 00:00:00.000');
});

// pushdown.test.js — pushing the cheap gate INTO the warehouse (advisory).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregateGateSQL, pushdownAggregateGate, countPushdown } from '../src/pushdown.js';

// A fake connector that answers the aggregate-gate query with one prepared row,
// and COUNT(*) with a fixed number — mirrors the arrayConnector test stub shape.
function fakeConn(gateRow, countN) {
  return {
    async *query(sql) {
      if (/COUNT\(\*\) AS n/i.test(sql)) { yield { n: countN }; return; }
      yield gateRow;
    },
    async count() { return countN; },
    async close() {},
  };
}

const COLS = ['amt', 'name'];
const TYPES = { amt: 'NUMBER(12,2)', name: 'VARCHAR(20)' };

test('aggregateGateSQL emits COUNT(*) + per-column nn, and SUM/MIN/MAX for numerics only', () => {
  const sql = aggregateGateSQL('schema.tbl', COLS, TYPES, 'region = 1');
  assert.match(sql, /COUNT\(\*\) AS row_count/);
  assert.match(sql, /COUNT\(amt\) AS nn_amt/);
  assert.match(sql, /SUM\(amt\) AS sum_amt/);
  assert.match(sql, /MIN\(amt\) AS min_amt/);
  assert.match(sql, /MAX\(amt\) AS max_amt/);
  assert.match(sql, /COUNT\(name\) AS nn_name/);
  assert.doesNotMatch(sql, /SUM\(name\)/); // text column: no SUM
  assert.match(sql, /FROM schema\.tbl WHERE region = 1/);
});

test('pushdownAggregateGate passes when both sides agree (and is flagged advisory)', async () => {
  const row = { row_count: 1000, nn_amt: 1000, sum_amt: '12345.67', min_amt: '0.00', max_amt: '99.99', nn_name: 1000 };
  const res = await pushdownAggregateGate({
    srcConn: fakeConn(row, 1000), tgtConn: fakeConn({ ...row }, 1000),
    columns: COLS, colTypes: TYPES, source: { table: 's' }, target: { table: 't' },
  });
  assert.equal(res.advisory, true);
  assert.equal(res.ok, true);
  assert.equal(res.rowCount.match, true);
  assert.ok(res.checks.find((c) => c.check === 'row_count' && c.verdict === 'PASS'));
});

test('pushdownAggregateGate FAILS fast on a row-count difference', async () => {
  const s = { row_count: 1000, nn_amt: 1000, sum_amt: '100.00', min_amt: '0.00', max_amt: '9.99', nn_name: 1000 };
  const t = { ...s, row_count: 999 };
  const res = await pushdownAggregateGate({
    srcConn: fakeConn(s, 1000), tgtConn: fakeConn(t, 999),
    columns: COLS, colTypes: TYPES, source: { table: 's' }, target: { table: 't' },
  });
  assert.equal(res.ok, false);
  assert.equal(res.rowCount.match, false);
  const rc = res.checks.find((c) => c.check === 'row_count');
  assert.equal(rc.verdict, 'FAIL');
});

test('pushdownAggregateGate detects an exact-numeric SUM difference', async () => {
  const s = { row_count: 10, nn_amt: 10, sum_amt: '100.00', min_amt: '1.00', max_amt: '20.00', nn_name: 10 };
  const t = { ...s, sum_amt: '100.01' }; // one paisa off
  const res = await pushdownAggregateGate({
    srcConn: fakeConn(s, 10), tgtConn: fakeConn(t, 10),
    columns: COLS, colTypes: TYPES, source: { table: 's' }, target: { table: 't' },
  });
  assert.equal(res.ok, false);
  assert.ok(res.checks.find((c) => c.check === 'sum' && c.column === 'amt' && c.verdict === 'FAIL'));
});

test('pushdownAggregateGate tolerates an approx-numeric SUM within tolerance', async () => {
  const types = { amt: 'FLOAT' };
  const s = { row_count: 10, nn_amt: 10, sum_amt: '100.0000000', min_amt: '1', max_amt: '20', nn_name: 10 };
  const t = { ...s, sum_amt: '100.0000001' }; // within atol
  const res = await pushdownAggregateGate({
    srcConn: fakeConn(s, 10), tgtConn: fakeConn(t, 10),
    columns: ['amt'], colTypes: types, source: { table: 's' }, target: { table: 't' }, atol: 1e-6, rtol: 0,
  });
  assert.equal(res.ok, true);
});

test('countPushdown prefers the connector count(); falls back to a COUNT(*) query', async () => {
  assert.equal(await countPushdown(fakeConn({}, 4321), 'tbl'), 4321);
  // a connector with no count() falls back to the query path
  const queryOnly = {
    async *query(sql) { if (/COUNT/i.test(sql)) yield { n: 77 }; },
  };
  assert.equal(await countPushdown(queryOnly, 'tbl'), 77);
});

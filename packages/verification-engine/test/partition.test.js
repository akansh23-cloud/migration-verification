// partition.test.js — partitioned execution + deterministic merge.
// The guarantee: evidenceHash(partitioned merge) === evidenceHash(single pass).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeJoinReconcile } from '../src/mergejoin.js';
import { partitionedReconcile, mergeResults, splitRanges, rangePredicateSQL } from '../src/partition.js';
import { combineAggregateOutputs, aggregate } from '../src/aggregate.js';
import { arraySource } from '../src/rowsource.js';
import { sortByKey } from '../src/keyorder.js';
import { evidenceHash, evidenceProjection } from '../src/evidence.js';

const TYPES = { id: 'NUMBER(10)', name: 'VARCHAR(20)', amt: 'NUMBER(12,2)', score: 'FLOAT' };
const COLS = ['id', 'name', 'amt', 'score'];
const KEY = ['id'];

function rows(n) {
  const o = [];
  for (let i = 1; i <= n; i++) o.push({ id: i, name: 'r' + i, amt: (i * 1.25).toFixed(2), score: i * 0.1 });
  return o;
}
const S = (d) => arraySource(sortByKey(d, KEY, TYPES), COLS, 'src');
const T = (d) => arraySource(sortByKey(d, KEY, TYPES), COLS, 'tgt');

async function single(s, t, opts) { return mergeJoinReconcile(S(s), T(t), opts); }
async function part(s, t, opts, partitions) { return partitionedReconcile(S(s), T(t), opts, { partitions }); }

test('combineAggregateOutputs equals a single-pass aggregate over the union', () => {
  const all = rows(101);
  const full = aggregate(all, COLS, TYPES);
  // arbitrary disjoint split (odd/even) to prove order-independence
  const a = aggregate(all.filter((_, i) => i % 2 === 0), COLS, TYPES);
  const b = aggregate(all.filter((_, i) => i % 2 === 1), COLS, TYPES);
  assert.equal(JSON.stringify(combineAggregateOutputs(a, b)), JSON.stringify(full));
});

test('partitioned == single-pass: clean data (full coverage)', async () => {
  const d = rows(500);
  const s = await single(d, d.map((x) => ({ ...x })), { key: KEY, colTypes: TYPES, rowCount: 500 });
  const p = await part(d, d.map((x) => ({ ...x })), { key: KEY, colTypes: TYPES, rowCount: 500 }, 7);
  assert.equal(s.verdict, 'PASS');
  assert.equal(p.verdict, 'PASS');
  assert.equal(evidenceHash(p), evidenceHash(s));
});

test('partitioned == single-pass: mixed defects (mismatch/missing/extra/tolerance/magnitude)', async () => {
  const s = rows(600);
  const t = s.map((x) => ({ ...x }));
  t[19].amt = '999.99';                       // value mismatch (id=20)
  t[100].amt = String(Number(t[100].amt) * 100); // magnitude shift (id=101)
  const t2 = t.filter((x) => x.id !== 7);     // missing id=7
  t2.push({ id: 9999, name: 'ghost', amt: '0.00', score: 0 }); // extra
  t2[200].score = t2[200].score + 5;          // tolerance fail
  const single1 = await single(s, t2, { key: KEY, colTypes: TYPES, rowCount: 600 });
  const part1 = await part(s, t2, { key: KEY, colTypes: TYPES, rowCount: 600 }, 5);
  assert.equal(single1.verdict, 'FAIL');
  assert.equal(part1.verdict, 'FAIL');
  assert.equal(evidenceHash(part1), evidenceHash(single1));
  // headline diagnosis identical too (magnitude shift is critical)
  assert.equal(part1.diagnosis.byClass[0].class, single1.diagnosis.byClass[0].class);
});

test('partitioned == single-pass: SAMPLED (above the full-diff threshold)', async () => {
  const s = rows(4000);
  const t = s.map((x) => ({ ...x, amt: '0.01' })); // every row corrupted
  const opts = { key: KEY, colTypes: TYPES, rowCount: 4000, fullDiffThreshold: 100, targetSampleRows: 200 };
  const s1 = await single(s, t, opts);
  assert.equal(s1.coverage.mode, 'sampled');
  for (const partitions of [1, 2, 3, 5, 9, 16]) {
    const p = await part(s, t, opts, partitions);
    assert.equal(evidenceHash(p), evidenceHash(s1), `partitions=${partitions} must equal single pass`);
  }
});

test('partitioned == single-pass: with declarative assertions (partition-safe rules)', async () => {
  const s = rows(800);
  const t = s.map((x) => ({ ...x }));
  t[300].amt = '-5.00'; // breaks the non-negative assertion
  const opts = {
    key: KEY, colTypes: TYPES, rowCount: 800,
    assertions: [
      { type: 'row_assertion', side: 'target', column: 'amt', op: '>=', value: 0, severity: 'high' },
      { type: 'aggregate_assertion', side: 'target', column: 'amt', agg: 'sum', op: '<=', value: 1e9 },
      { type: 'unique', columns: ['id'], side: 'target', severity: 'high' }, // key-scoped => partition-safe
    ],
  };
  const s1 = await single(s, t, opts);
  const p = await part(s, t, opts, 6);
  assert.equal(s1.verdict, 'FAIL'); // negative amt
  assert.equal(evidenceHash(p), evidenceHash(s1));
  assert.equal(p.assertions.failed, s1.assertions.failed);
});

test('partitioned preserves the schema block (added column)', async () => {
  const s = rows(100);
  const t = s.map((x) => ({ ...x, extra: 'z' }));
  const sortedS = arraySource(sortByKey(s, KEY, TYPES), COLS, 'src');
  const sortedT = arraySource(sortByKey(t, KEY, TYPES), ['id', 'name', 'amt', 'score', 'extra'], 'tgt');
  const single1 = await mergeJoinReconcile(sortedS, sortedT, { key: KEY, colTypes: TYPES, rowCount: 100 });
  const part1 = await partitionedReconcile(
    arraySource(sortByKey(s, KEY, TYPES), COLS, 'src'),
    arraySource(sortByKey(t, KEY, TYPES), ['id', 'name', 'amt', 'score', 'extra'], 'tgt'),
    { key: KEY, colTypes: TYPES, rowCount: 100 }, { partitions: 4 },
  );
  assert.equal(part1.schema.counts.added, 1);
  assert.equal(evidenceHash(part1), evidenceHash(single1));
});

test('the merged result carries no aggregateState (matches the default shape)', async () => {
  const d = rows(50);
  const p = await part(d, d.map((x) => ({ ...x })), { key: KEY, colTypes: TYPES, rowCount: 50 }, 3);
  assert.equal('aggregateState' in p, false);
  // and the projection has the same top-level keys a single pass produces
  const s = await single(d, d.map((x) => ({ ...x })), { key: KEY, colTypes: TYPES, rowCount: 50 });
  assert.deepEqual(Object.keys(evidenceProjection(p)).sort(), Object.keys(evidenceProjection(s)).sort());
});

test('mergeResults refuses partitions without aggregateState', () => {
  assert.throws(() => mergeResults([{ keyedDiff: {}, meta: {} }], {}), /includeAggregateState/);
});

test('splitRanges produces n contiguous half-open ranges; last is unbounded', () => {
  const r = splitRanges(0, 100, 4);
  assert.equal(r.length, 4);
  assert.equal(r[0].lo, null);          // first unbounded below
  assert.equal(r[3].hi, null);          // last unbounded above (includes max)
  assert.equal(r[1].lo, r[0].hi);       // contiguous
});

test('rangePredicateSQL builds a half-open numeric range', () => {
  assert.equal(rangePredicateSQL('id', 10, 20), 'id >= 10 AND id < 20');
  assert.equal(rangePredicateSQL('id', null, 20), 'id < 20');
  assert.equal(rangePredicateSQL('id', 10, null), 'id >= 10');
  assert.equal(rangePredicateSQL('k', 'a', 'm'), "k >= 'a' AND k < 'm'");
});

test('a custom partitioner is honoured and still merges to the single pass', async () => {
  const d = rows(300);
  const t = d.map((x) => ({ ...x }));
  t[50].name = 'X';
  const s1 = await single(d, t, { key: KEY, colTypes: TYPES, rowCount: 300 });
  // odd/even custom partitioner (NOT contiguous by key) — counts/aggregates still
  // merge exactly; only the capped-exemplar ORDER could differ, which this test
  // tolerates by comparing counts + verdict rather than the full hash.
  const p = await partitionedReconcile(S(d), T(t), { key: KEY, colTypes: TYPES, rowCount: 300 }, {
    partitions: 2, partitioner: (row) => Number(row.id) % 2,
  });
  assert.equal(p.verdict, s1.verdict);
  assert.equal(p.keyedDiff.mismatched, s1.keyedDiff.mismatched);
  assert.equal(p.summary.rowCount.source, s1.summary.rowCount.source);
});

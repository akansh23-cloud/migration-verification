// mergejoin.test.js — the streaming merge-join reconciler.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeJoinReconcile } from '../src/mergejoin.js';
import { arraySource } from '../src/rowsource.js';
import { sortByKey } from '../src/keyorder.js';

const TYPES = { id: 'NUMBER(10)', name: 'VARCHAR(20)', amt: 'NUMBER(12,2)', score: 'FLOAT' };
const KEY = ['id'];
const COLS = ['id', 'name', 'amt', 'score'];

function rows(n) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    out.push({ id: i, name: 'r' + i, amt: (i * 1.25).toFixed(2), score: i * 0.1 });
  }
  return out;
}
function src(data) { return arraySource(sortByKey(data, KEY, TYPES), COLS, 'src'); }
function tgt(data, presorted = false) {
  return arraySource(presorted ? data : sortByKey(data, KEY, TYPES), COLS, 'tgt');
}

test('identical sorted streams reconcile to PASS with full match', async () => {
  const data = rows(50);
  const r = await mergeJoinReconcile(src(data), tgt(data.map((x) => ({ ...x }))), { key: KEY, colTypes: TYPES });
  assert.equal(r.verdict, 'PASS');
  assert.equal(r.meta.engine, 'streaming-merge-join');
  assert.equal(r.keyedDiff.matched, 50);
  assert.equal(r.keyedDiff.mismatched, 0);
  assert.equal(r.keyedDiff.missingInTarget, 0);
  assert.equal(r.keyedDiff.extraInTarget, 0);
  assert.equal(r.summary.rowCount.source, 50);
  assert.equal(r.summary.rowCount.target, 50);
});

test('a single changed exact cell FAILs and localises the key', async () => {
  const data = rows(50);
  const broken = data.map((x) => ({ ...x }));
  broken[19].amt = '999.99'; // id 20
  const r = await mergeJoinReconcile(src(data), tgt(broken), { key: KEY, colTypes: TYPES });
  assert.equal(r.verdict, 'FAIL');
  assert.equal(r.keyedDiff.mismatched, 1);
  assert.equal(r.keyedDiff.exemplars.mismatched[0].key, 'id=20');
});

test('numeric reformatting alone does not false-fail', async () => {
  const data = rows(20);
  const reformatted = data.map((x) => ({ ...x, amt: String(Number(x.amt)) })); // 1.25 -> "1.25", 5.00 -> "5"
  const r = await mergeJoinReconcile(src(data), tgt(reformatted), { key: KEY, colTypes: TYPES });
  assert.equal(r.verdict, 'PASS');
  assert.equal(r.keyedDiff.mismatched, 0);
});

test('missing and extra rows are both detected', async () => {
  const data = rows(30);
  const broken = data.filter((x) => x.id !== 7).map((x) => ({ ...x }));
  broken.push({ id: 999, name: 'ghost', amt: '0.00', score: 0 });
  const r = await mergeJoinReconcile(src(data), tgt(broken), { key: KEY, colTypes: TYPES });
  assert.equal(r.verdict, 'FAIL');
  assert.equal(r.keyedDiff.missingInTarget, 1);
  assert.equal(r.keyedDiff.extraInTarget, 1);
  assert.deepEqual(r.keyedDiff.exemplars.missingInTarget, ['id=7']);
  assert.deepEqual(r.keyedDiff.exemplars.extraInTarget, ['id=999']);
});

test('sub-epsilon float drift passes; large float drift fails on tolerance only', async () => {
  const data = rows(20);
  const tiny = data.map((x) => ({ ...x, score: x.score + 1e-12 }));
  const ok = await mergeJoinReconcile(src(data), tgt(tiny), { key: KEY, colTypes: TYPES });
  assert.equal(ok.verdict, 'PASS');
  assert.equal(ok.tolerance.mismatched, 0);

  const big = data.map((x) => ({ ...x }));
  big[10].score = big[10].score + 5; // id 11
  const bad = await mergeJoinReconcile(src(data), tgt(big), { key: KEY, colTypes: TYPES });
  assert.equal(bad.verdict, 'FAIL');
  assert.equal(bad.tolerance.mismatched, 1);
  assert.equal(bad.keyedDiff.mismatched, 0); // float excluded from row hash
  assert.equal(bad.tolerance.exemplars[0].key, 'id=11');
});

test('streams that are not key-sorted are caught, not silently wrong', async () => {
  const data = rows(20);
  const unsorted = sortByKey(data, KEY, TYPES).map((x) => ({ ...x }));
  // swap two adjacent rows to break the ordering contract
  [unsorted[5], unsorted[6]] = [unsorted[6], unsorted[5]];
  const r = await mergeJoinReconcile(src(data), tgt(unsorted, true), { key: KEY, colTypes: TYPES });
  assert.ok(r.keyedDiff.outOfOrder > 0);
  assert.equal(r.verdict, 'FAIL');
});

test('streaming sampling is deterministic and participates in the diff', async () => {
  const data = rows(4000);
  // corrupt every row's amt so any sampled row must mismatch
  const broken = data.map((x) => ({ ...x, amt: '0.01' }));
  const opts = { key: KEY, colTypes: TYPES, rowCount: 4000, fullDiffThreshold: 100, targetSampleRows: 200 };
  const a = await mergeJoinReconcile(src(data), tgt(broken), opts);
  const b = await mergeJoinReconcile(src(data), tgt(broken.map((x) => ({ ...x }))), opts);
  assert.equal(a.coverage.mode, 'sampled');
  assert.ok(a.keyedDiff.sampled.source > 0 && a.keyedDiff.sampled.source < 4000);
  // every sampled row was corrupted, so mismatched equals the sampled count
  assert.equal(a.keyedDiff.mismatched, a.keyedDiff.sampled.source);
  // identical inputs -> identical sampling -> identical counts
  assert.equal(a.keyedDiff.sampled.source, b.keyedDiff.sampled.source);
  assert.equal(a.keyedDiff.mismatched, b.keyedDiff.mismatched);
  assert.equal(a.verdict, 'FAIL');
});

test('the engine surfaces a diagnosis: a magnitude shift reads as critical', async () => {
  const data = rows(20);
  const broken = data.map((x) => ({ ...x }));
  broken[5].amt = String(Number(broken[5].amt) * 100); // 100x — decimal-place error, id 6
  const r = await mergeJoinReconcile(src(data), tgt(broken), { key: KEY, colTypes: TYPES });
  assert.equal(r.verdict, 'FAIL');
  assert.ok(r.diagnosis, 'diagnosis present');
  assert.equal(r.diagnosis.byClass[0].class, 'MAGNITUDE_SHIFT');
  assert.equal(r.diagnosis.severityHeadline.topSeverity, 'critical');
  assert.match(r.diagnosis.severityHeadline.interpretation, /do not sign off/i);
});

test('diagnosis can be disabled', async () => {
  const data = rows(10);
  const broken = data.map((x) => ({ ...x }));
  broken[2].name = 'CHANGED';
  const r = await mergeJoinReconcile(src(data), tgt(broken), { key: KEY, colTypes: TYPES, diagnose: false });
  assert.equal(r.diagnosis, null);
  assert.equal(r.keyedDiff.mismatched, 1); // still detected, just not classified
});

test('no row-count hint forces full coverage', async () => {
  const data = rows(10);
  const r = await mergeJoinReconcile(src(data), tgt(data.map((x) => ({ ...x }))), {
    key: KEY, colTypes: TYPES, fullDiffThreshold: 2, targetSampleRows: 2,
  });
  assert.equal(r.coverage.mode, 'full');
  assert.equal(r.keyedDiff.matched, 10);
});

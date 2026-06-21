import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcile } from '../src/reconcile.js';
import { arraySource } from '../src/rowsource.js';

const colTypes = {
  id: 'NUMBER(10)',
  name: 'VARCHAR(40)',
  balance: 'NUMBER(12,2)',
  score: 'FLOAT',
  payload: 'VARCHAR(16777216)',
};
const COLS = ['id', 'name', 'balance', 'score', 'payload'];

function mk(n) {
  const rows = [];
  for (let i = 1; i <= n; i++) {
    rows.push({
      id: String(i),
      name: `user_${i}`,
      balance: (i * 1.25).toFixed(2),
      score: String(Math.sin(i)),
      payload: `doc-${i}-`.repeat(5),
    });
  }
  return rows;
}

const common = { colTypes, key: ['id'] };

test('identical tables reconcile to PASS', () => {
  const rows = mk(200);
  const r = reconcile(arraySource(rows, COLS, 'src'), arraySource(rows.map((x) => ({ ...x })), COLS, 'tgt'), common);
  assert.equal(r.verdict, 'PASS');
  assert.equal(r.keyedDiff.matched, 200);
  assert.equal(r.keyedDiff.mismatched, 0);
  assert.equal(r.coverage.mode, 'full');
});

test('a single changed cell fails with a mismatch exemplar', () => {
  const src = mk(200);
  const tgt = src.map((x) => ({ ...x }));
  tgt[42].name = 'tampered';
  const r = reconcile(arraySource(src, COLS, 'src'), arraySource(tgt, COLS, 'tgt'), common);
  assert.equal(r.verdict, 'FAIL');
  assert.equal(r.keyedDiff.mismatched, 1);
  assert.ok(r.keyedDiff.exemplars.mismatched.length >= 1);
});

test('a row missing in target is detected', () => {
  const src = mk(200);
  const tgt = src.slice(0, 199).map((x) => ({ ...x }));
  const r = reconcile(arraySource(src, COLS, 'src'), arraySource(tgt, COLS, 'tgt'), common);
  assert.equal(r.verdict, 'FAIL');
  assert.equal(r.keyedDiff.missingInTarget, 1);
});

test('an extra row in target is detected', () => {
  const src = mk(200);
  const tgt = src.map((x) => ({ ...x }));
  tgt.push({ id: '999', name: 'ghost', balance: '0.00', score: '0', payload: 'x' });
  const r = reconcile(arraySource(src, COLS, 'src'), arraySource(tgt, COLS, 'tgt'), common);
  assert.equal(r.verdict, 'FAIL');
  assert.equal(r.keyedDiff.extraInTarget, 1);
});

test('sub-epsilon float drift passes; large float drift fails on tolerance', () => {
  const src = mk(100);
  const okTgt = src.map((x) => ({ ...x, score: String(Number(x.score) + 1e-12) }));
  const okR = reconcile(arraySource(src, COLS, 'src'), arraySource(okTgt, COLS, 'tgt'), { ...common, atol: 1e-6, rtol: 1e-9 });
  assert.equal(okR.verdict, 'PASS', JSON.stringify(okR.tolerance));

  const badTgt = src.map((x) => ({ ...x }));
  badTgt[10].score = String(Number(badTgt[10].score) + 0.5);
  const badR = reconcile(arraySource(src, COLS, 'src'), arraySource(badTgt, COLS, 'tgt'), { ...common, atol: 1e-6, rtol: 1e-9 });
  assert.equal(badR.verdict, 'FAIL');
  assert.equal(badR.tolerance.mismatched, 1);
});

test('LOB truncation changes the row hash and fails', () => {
  const src = mk(100);
  const tgt = src.map((x) => ({ ...x }));
  tgt[5].payload = tgt[5].payload.slice(0, 3); // truncated large value
  const r = reconcile(arraySource(src, COLS, 'src'), arraySource(tgt, COLS, 'tgt'), common);
  assert.equal(r.verdict, 'FAIL');
  assert.equal(r.keyedDiff.mismatched, 1);
});

test('numeric reformatting (1.50 vs 1.5) does NOT cause a false failure', () => {
  const src = mk(50);
  const tgt = src.map((x) => ({ ...x, balance: String(Number(x.balance)) })); // 1.25 vs "1.25", 5.00 vs "5"
  // make one balance an integer-valued .00 to test trailing-zero handling
  src[0].balance = '5.00';
  tgt[0].balance = '5';
  const r = reconcile(arraySource(src, COLS, 'src'), arraySource(tgt, COLS, 'tgt'), common);
  assert.equal(r.verdict, 'PASS');
});

test('keyless mode proves set equality but warns it cannot localise', () => {
  const rows = mk(100);
  const r = reconcile(
    arraySource(rows, COLS, 'src'),
    arraySource([...rows.map((x) => ({ ...x }))].reverse(), COLS, 'tgt'),
    { colTypes }, // no key
  );
  assert.equal(r.summary.keyMode, 'keyless');
  assert.equal(r.verdict, 'WARN'); // clean, but keyless => WARN
  assert.equal(r.keyedDiff.mismatched, 0);
});

test('sampling: deterministic, same result across runs, catches planted corruption', () => {
  const src = mk(2000);
  const tgt = src.map((x) => ({ ...x }));
  // corrupt 200 rows -> well above detection floor at this rate
  for (let i = 0; i < 200; i++) tgt[i * 9 % 2000].name = 'X';
  const cfg = { ...common, fullDiffThreshold: 500, targetSampleRows: 800 };
  const r1 = reconcile(arraySource(src, COLS, 's'), arraySource(tgt, COLS, 't'), cfg);
  const r2 = reconcile(arraySource(src, COLS, 's'), arraySource(tgt, COLS, 't'), cfg);
  assert.equal(r1.coverage.mode, 'sampled');
  assert.equal(r1.verdict, 'FAIL');
  // determinism: identical sampled counts and mismatch counts across runs
  assert.equal(r1.keyedDiff.sampled.source, r2.keyedDiff.sampled.source);
  assert.equal(r1.keyedDiff.mismatched, r2.keyedDiff.mismatched);
});

test('column set differences are reported', () => {
  const src = mk(10);
  const tgt = src.map(({ payload, ...rest }) => rest); // target dropped a column
  const r = reconcile(arraySource(src, COLS, 's'), arraySource(tgt, ['id', 'name', 'balance', 'score'], 't'), common);
  assert.deepEqual(r.summary.columnsOnlyInSource, ['payload']);
});

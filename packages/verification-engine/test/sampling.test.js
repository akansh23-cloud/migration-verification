import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSample, shouldSample, detectionFloor, samplePredicateSQL } from '../src/sampling.js';
import { rowKey } from '../src/rowhash.js';

test('full coverage at or below threshold', () => {
  const p = planSample(1000, { fullDiffThreshold: 500_000 });
  assert.equal(p.mode, 'full');
  assert.equal(p.rate, 1);
  // everything is sampled
  for (let i = 0; i < 50; i++) {
    assert.ok(shouldSample(rowKey({ id: i }, ['id']), p));
  }
});

test('sampling kicks in above threshold and targets a row count', () => {
  const p = planSample(10_000_000, { fullDiffThreshold: 500_000, targetSampleRows: 50_000 });
  assert.equal(p.mode, 'sampled');
  assert.ok(p.rate > 0 && p.rate < 1);
  // expected sampled near target
  assert.ok(Math.abs(p.expectedSampled - 50_000) < 5_000);
});

test('membership is a pure function of the key (source-independent)', () => {
  const p = planSample(10_000_000, { fullDiffThreshold: 500_000, targetSampleRows: 50_000 });
  // The SAME key always yields the SAME decision — this is what lets the
  // source and target independently select the identical sample.
  for (let i = 0; i < 100; i++) {
    const k = rowKey({ id: i * 7 + 3 }, ['id']);
    const d1 = shouldSample(k, p);
    const d2 = shouldSample(k, p);
    assert.equal(d1, d2);
  }
});

test('achieved sample rate is close to planned over many keys', () => {
  const p = planSample(2_000_000, { fullDiffThreshold: 500_000, targetSampleRows: 100_000 });
  let hits = 0;
  const N = 200_000;
  for (let i = 0; i < N; i++) {
    if (shouldSample(rowKey({ id: i }, ['id']), p)) hits++;
  }
  const observed = hits / N;
  // within 20% relative of the planned rate (hash uniformity over 200k keys)
  assert.ok(Math.abs(observed - p.rate) / p.rate < 0.2,
    `observed ${observed} vs planned ${p.rate}`);
});

test('detectionFloor math', () => {
  // full coverage detects any single-row defect
  assert.equal(detectionFloor(1, 0.99), 1);
  // at 1% sampling, ~459 rows must be hit for 99% detection
  const floor = detectionFloor(0.01, 0.99);
  assert.ok(floor >= 450 && floor <= 470, `got ${floor}`);
});

test('SQL predicate is emitted for sampled plans only', () => {
  const full = planSample(100, {});
  const sampled = planSample(10_000_000, { fullDiffThreshold: 500_000 });
  assert.equal(samplePredicateSQL(full), null);
  assert.match(samplePredicateSQL(sampled, 'pk'), /MOD\(ABS\(HASH\(pk\)\), \d+\) < \d+/);
});

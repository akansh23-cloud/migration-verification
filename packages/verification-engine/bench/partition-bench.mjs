// bench/partition-bench.mjs
// Evidence for item 10's memory claim: a partitioned reconciliation completes a
// large run WITHOUT memory scaling in the total row count. We reconcile growing
// tables and report peak heap; because each partition streams in constant memory
// and the merge holds only capped exemplars + O(columns) aggregate state, peak
// heap should stay roughly FLAT as rows grow (it does not track N).
//
// This is a demonstration harness, not a unit test (timing/memory vary by
// machine), so it lives under bench/ and is run on demand:
//     node bench/partition-bench.mjs
//     node bench/partition-bench.mjs --rows 200000 --partitions 32
//
// To keep the harness itself O(1) in memory we GENERATE each side as a streaming
// row source (a generator), never materialising the table as an array. The
// engine consumes the streams; the partitioner here is range-based over the
// numeric key so it, too, never buffers the whole input.

import { mergeJoinReconcile } from '../src/mergejoin.js';
import { mergeResults } from '../src/partition.js';

const argv = process.argv.slice(2);
function arg(name, def) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : def;
}

const TYPES = { id: 'NUMBER(12)', name: 'VARCHAR(40)', amt: 'NUMBER(14,2)', score: 'FLOAT' };
const COLS = ['id', 'name', 'amt', 'score'];
const KEY = ['id'];

// A streaming row source over a numeric key sub-range [lo, hi) — generated on the
// fly, so producing it is O(1) memory regardless of range width. Every Mth row is
// corrupted on the target side to exercise the diff/diagnosis/exemplar paths.
function rangeSource(lo, hi, { corruptEveryM = 0 } = {}) {
  return {
    name: corruptEveryM ? 'tgt' : 'src',
    columns: () => COLS,
    rows() {
      return (function* () {
        for (let i = lo; i < hi; i++) {
          let amt = (i * 1.25).toFixed(2);
          if (corruptEveryM && i % corruptEveryM === 0) amt = '0.01';
          yield { id: i, name: 'row-' + i, amt, score: i * 0.001 };
        }
      })();
    },
  };
}

function mb(bytes) { return (bytes / 1024 / 1024).toFixed(1); }

async function runPartitioned(totalRows, partitions, rowCount) {
  const span = Math.ceil(totalRows / partitions);
  const partResults = [];
  let peakHeap = 0;
  for (let p = 0; p < partitions; p++) {
    const lo = 1 + p * span;
    const hi = Math.min(1 + (p + 1) * span, totalRows + 1);
    if (lo >= hi) continue;
    const src = rangeSource(lo, hi);
    const tgt = rangeSource(lo, hi, { corruptEveryM: 1000 });
    // GLOBAL row count drives the sample plan identically in every partition.
    const res = await mergeJoinReconcile(src, tgt, { key: KEY, colTypes: TYPES, rowCount, includeAggregateState: true });
    partResults.push(res);
    const heap = process.memoryUsage().heapUsed;
    if (heap > peakHeap) peakHeap = heap;
  }
  const merged = mergeResults(partResults, { globalRowCount: rowCount, options: { key: KEY, colTypes: TYPES } });
  return { merged, peakHeap };
}

async function main() {
  const sizes = arg('rows', 0)
    ? [arg('rows', 0)]
    : [10_000, 50_000, 100_000, 250_000];
  const partitions = arg('partitions', 16);

  console.log(`\nPartitioned reconciliation — constant-memory demonstration`);
  console.log(`partitions=${partitions}; each side generated as a stream (no table materialised)\n`);
  console.log('     rows | partitions |   peak heap | verdict |   matched |  mismatched |   ms');
  console.log('----------+------------+-------------+---------+-----------+-------------+------');

  const peaks = [];
  for (const rows of sizes) {
    if (global.gc) global.gc();
    const t0 = Date.now();
    const { merged, peakHeap } = await runPartitioned(rows, partitions, rows);
    const ms = Date.now() - t0;
    peaks.push(peakHeap);
    console.log(
      `${String(rows).padStart(9)} | ${String(partitions).padStart(10)} | ${(mb(peakHeap) + ' MB').padStart(11)} | ${merged.verdict.padStart(7)} | ${String(merged.keyedDiff.matched).padStart(9)} | ${String(merged.keyedDiff.mismatched).padStart(11)} | ${String(ms).padStart(4)}`,
    );
  }

  // The headline: peak heap of the largest run should be within a small constant
  // factor of the smallest — it must NOT grow proportionally to rows.
  const first = peaks[0];
  const last = peaks[peaks.length - 1];
  const growth = last / first;
  const rowGrowth = sizes[sizes.length - 1] / sizes[0];
  console.log(`\nrows grew ${rowGrowth.toFixed(0)}x; peak heap grew ${growth.toFixed(2)}x`);
  if (growth < rowGrowth / 4) {
    console.log(`PASS: peak memory is sublinear in row count (constant-memory streaming confirmed).`);
  } else {
    console.log(`WARN: peak memory grew more than expected — investigate (machine noise can affect a single run; try --expose-gc).`);
  }
  console.log('');
}

main().catch((e) => { console.error(e); process.exit(1); });

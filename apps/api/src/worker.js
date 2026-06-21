// worker.js (module)
// The run worker. POST .../runs only enqueues a run (status 'pending'); this is
// what actually executes it, off the request path. Deliberately split in two:
//
//   processNextRun(store, opts) — claim ONE pending run and execute it. No
//     timers, no sleeping: easy to unit-test and to call from a custom loop.
//   runWorker(store, opts)      — the long-running loop the standalone process
//     uses: drain pending runs, then poll every intervalMs, until aborted.
//
// The engine, the store's persistence, and the evidence bundle are untouched.
// The worker only moves a run through pending -> running -> completed/failed;
// completeRun/failRun + findings remain owned by runner.executeRun. Determinism
// is unaffected — the same inputs still produce the same evidenceHash; only
// *when* and *where* the engine runs has changed.

import { executeRun as defaultExecuteRun } from './runner.js';
import { emitRunEvents as defaultEmitRunEvents } from './events.js';

/**
 * Claim the oldest pending run and execute it.
 * @param {object} store                 createStore(db) instance
 * @param {object} [opts]
 * @param {Function} [opts.executeRun]    injectable for tests; defaults to runner.executeRun
 * @returns {Promise<object|null>} the finished run row, or null if the queue is empty.
 */
export async function processNextRun(store, { executeRun = defaultExecuteRun, emitEvents = defaultEmitRunEvents } = {}) {
  // The pending queue is GLOBAL across tenants — one worker drains every
  // workspace. claimNextRun is intentionally unscoped and returns the run row
  // (which carries its workspace_id); we then scope all per-run work to that
  // workspace so a run can only ever touch its own tenant's data.
  const run = await store.claimNextRun(); // pending -> running (atomic), or null
  if (!run) return null;

  const scoped = store.forWorkspace(run.workspace_id);
  const tablePair = await scoped.getTablePair(run.table_pair_id);
  if (!tablePair) {
    return scoped.failRun(run.id, `Table pair not found: ${run.table_pair_id}`);
  }

  let finished;
  try {
    // executeRun persists completed/failed + findings itself and does not throw
    // for engine/data errors. This try/catch is defense-in-depth so a surprise
    // throw can never leave the run stuck in 'running'.
    finished = await executeRun(scoped, run, tablePair, run.engine ? { engine: run.engine } : {});
  } catch (e) {
    finished = await scoped.failRun(run.id, 'Worker error: ' + (e?.message || String(e)));
  }

  // Emit outbound events for the terminal run (best-effort + idempotent). This
  // only READS authoritative totals and fans out to subscriptions; it can never
  // alter the run, its counts, hash, verdict, or evidence. A failure here must
  // not change the run's outcome, so it is swallowed.
  if (emitEvents) {
    try { await emitEvents(scoped, finished); } catch (e) { console.error('[worker] event emit error:', e?.message || e); }
  }
  return finished;
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

/**
 * Run the worker loop until `signal` aborts. Recovers orphaned runs, drains all
 * pending runs, then polls every `intervalMs`.
 * @param {object} store
 * @param {object} [opts]
 * @param {number} [opts.intervalMs]        idle poll interval (default 1000)
 * @param {number} [opts.staleAfterMs]      a 'running' run older than this is
 *                                          presumed orphaned and re-queued
 *                                          (default 15 min)
 * @param {number} [opts.recoverEveryMs]    how often to sweep for orphans
 *                                          (default: staleAfterMs)
 * @param {AbortSignal} [opts.signal]       stop signal
 * @param {Function} [opts.executeRun]      injectable executor (tests)
 * @param {Function} [opts.beforeClaim]     awaited at the top of each loop cycle,
 *                                          BEFORE claiming a run. The bundled
 *                                          process uses this to tick the
 *                                          scheduler on the SAME loop, so the two
 *                                          never hold overlapping transactions on
 *                                          a single (SQLite) connection.
 * @param {Function} [opts.onProcessed]     called with each finished run row
 * @param {Function} [opts.onRecovered]     called with the count re-queued
 */
export async function runWorker(store, {
  intervalMs = 1000,
  staleAfterMs = 15 * 60 * 1000,
  recoverEveryMs,
  signal,
  executeRun,
  beforeClaim,
  onProcessed,
  onRecovered,
} = {}) {
  const recoverInterval = recoverEveryMs ?? staleAfterMs;
  let lastRecover = 0;

  const maybeRecover = async () => {
    const now = Date.now();
    if (now - lastRecover < recoverInterval) return;
    lastRecover = now;
    try {
      const n = await store.recoverStaleRuns(staleAfterMs);
      if (n > 0) onRecovered?.(n);
    } catch (e) {
      console.error('[worker] stale-run recovery error:', e?.message || e);
    }
  };

  // Sweep once on startup: a crash leaves runs stranded in 'running', and the
  // freshly-started worker should reclaim them before draining the queue.
  await maybeRecover();

  while (!signal?.aborted) {
    // Optional pre-claim hook (the bundled process ticks the scheduler here, on
    // THIS loop, so a scheduler claim and a run claim never overlap on one
    // connection). Errors are logged and do not stop the worker.
    if (beforeClaim) {
      try { await beforeClaim(); } catch (e) { console.error('[worker] beforeClaim error:', e?.message || e); }
      if (signal?.aborted) break;
    }
    let processed = null;
    try {
      processed = await processNextRun(store, { executeRun });
    } catch (e) {
      console.error('[worker] unexpected error:', e?.message || e);
    }
    if (processed) {
      onProcessed?.(processed);
      continue; // keep draining while work remains
    }
    if (signal?.aborted) break;
    // Idle: periodically reclaim orphaned runs, then wait.
    await maybeRecover();
    await sleep(intervalMs, signal);
  }
}

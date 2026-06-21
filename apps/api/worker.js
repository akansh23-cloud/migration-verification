// worker.js — run worker entry point.
// Opens the metadata DB and processes queued verification runs until stopped
// (Ctrl-C). Pair it with the API:
//   npm run worker            (repo root)
//   npm run worker -w @map/api
// `npm run dev` starts it automatically alongside the API and web app.
//
// The pending queue is global across tenants; the worker scopes each claimed
// run to its own workspace (see src/worker.js).

import { openDb } from './src/db.js';
import { createStore } from './src/store.js';
import { runWorker } from './src/worker.js';
import { processDueSchedules } from './src/scheduler.js';
import { DB_CONFIG, ARTIFACTS_ROOT } from './src/config.js';

const POLL_MS = Number(process.env.MAP_WORKER_POLL_MS || 1000);
const STALE_AFTER_MS = Number(process.env.MAP_WORKER_STALE_AFTER_MS || 15 * 60 * 1000);
// The schedule ticker shares this process and runs on the SAME worker loop (via
// the beforeClaim hook), so it never overlaps a run claim on one connection. It
// only ENQUEUES due runs onto the queue the worker drains. MAP_SCHEDULER=off
// disables it; MAP_SCHEDULER_TICK_MS throttles how often a tick actually scans.
const SCHEDULER_ENABLED = (process.env.MAP_SCHEDULER || 'on').toLowerCase() !== 'off';
const SCHEDULER_TICK_MS = Number(process.env.MAP_SCHEDULER_TICK_MS || 30 * 1000);

const driver = await openDb(DB_CONFIG);
const store = createStore(driver);
const controller = new AbortController();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`\n[worker] ${sig} received — finishing current run and stopping.`);
    controller.abort();
  });
}

console.log('Migration Assurance Platform — run worker');
console.log(`  metadata db ${DB_CONFIG.driver}${DB_CONFIG.driver === 'sqlite' ? ` (${DB_CONFIG.url})` : ''}`);
console.log(`  artifacts   ${ARTIFACTS_ROOT}/runs/<runId>/`);
console.log(`  polling     every ${POLL_MS}ms for pending runs`);
console.log(`  recovery    re-queues runs stuck in 'running' > ${STALE_AFTER_MS}ms`);
console.log(`  scheduler   ${SCHEDULER_ENABLED ? `enqueues due schedules (scan every ${SCHEDULER_TICK_MS}ms)` : 'disabled (MAP_SCHEDULER=off)'}`);

// Tick the scheduler on the worker's own loop (throttled), so a scheduler claim
// and a run claim are never in flight together on a single connection. A tick
// only ENQUEUES due runs; the worker then drains them deterministically.
let lastTick = 0;
const tickScheduler = async () => {
  const now = Date.now();
  if (now - lastTick < SCHEDULER_TICK_MS) return;
  lastTick = now;
  const fired = await processDueSchedules(store, { now: new Date().toISOString() });
  if (fired.length) console.log(`  ⏰ enqueued ${fired.length} scheduled run${fired.length === 1 ? '' : 's'}`);
};

await runWorker(store, {
  intervalMs: POLL_MS,
  staleAfterMs: STALE_AFTER_MS,
  signal: controller.signal,
  beforeClaim: SCHEDULER_ENABLED ? tickScheduler : undefined,
  onProcessed: (run) =>
    console.log(`  ✓ ${run.id} → ${run.status}${run.verdict ? ` (${run.verdict})` : ''}`),
  onRecovered: (n) =>
    console.log(`  ↺ re-queued ${n} orphaned run${n === 1 ? '' : 's'} stuck in 'running'`),
});

await driver.close?.();
console.log('[worker] stopped.');

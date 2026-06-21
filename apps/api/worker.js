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
import { processDueDeliveries } from './src/events.js';
import { DB_CONFIG, ARTIFACTS_ROOT } from './src/config.js';

const POLL_MS = Number(process.env.MAP_WORKER_POLL_MS || 1000);
const STALE_AFTER_MS = Number(process.env.MAP_WORKER_STALE_AFTER_MS || 15 * 60 * 1000);
// The schedule ticker shares this process and runs on the SAME worker loop (via
// the beforeClaim hook), so it never overlaps a run claim on one connection. It
// only ENQUEUES due runs onto the queue the worker drains. MAP_SCHEDULER=off
// disables it; MAP_SCHEDULER_TICK_MS throttles how often a tick actually scans.
const SCHEDULER_ENABLED = (process.env.MAP_SCHEDULER || 'on').toLowerCase() !== 'off';
const SCHEDULER_TICK_MS = Number(process.env.MAP_SCHEDULER_TICK_MS || 30 * 1000);
// The webhook delivery drainer also rides the worker loop: it POSTs DUE
// deliveries (outside any DB transaction) with retries. MAP_WEBHOOKS=off disables
// it; MAP_WEBHOOK_TICK_MS throttles scans; MAP_WEBHOOK_BATCH caps per scan.
const WEBHOOKS_ENABLED = (process.env.MAP_WEBHOOKS || 'on').toLowerCase() !== 'off';
const WEBHOOK_TICK_MS = Number(process.env.MAP_WEBHOOK_TICK_MS || 5 * 1000);
const WEBHOOK_BATCH = Number(process.env.MAP_WEBHOOK_BATCH || 20);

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
console.log(`  webhooks    ${WEBHOOKS_ENABLED ? `delivers due events (scan every ${WEBHOOK_TICK_MS}ms, batch ${WEBHOOK_BATCH})` : 'disabled (MAP_WEBHOOKS=off)'}`);

// Tick the scheduler + the webhook delivery drainer on the worker's own loop
// (throttled), so a scheduler/delivery DB claim is never in flight together with
// a run claim on a single connection. Scheduler ticks ENQUEUE due runs; the
// delivery drainer POSTs due webhooks (the HTTP POST happens outside any
// transaction). Both only run when their throttle window has elapsed.
let lastSchedTick = 0;
let lastHookTick = 0;
const tick = async () => {
  const now = Date.now();
  if (SCHEDULER_ENABLED && now - lastSchedTick >= SCHEDULER_TICK_MS) {
    lastSchedTick = now;
    const fired = await processDueSchedules(store, { now: new Date().toISOString() });
    if (fired.length) console.log(`  ⏰ enqueued ${fired.length} scheduled run${fired.length === 1 ? '' : 's'}`);
  }
  if (WEBHOOKS_ENABLED && Date.now() - lastHookTick >= WEBHOOK_TICK_MS) {
    lastHookTick = Date.now();
    const sent = await processDueDeliveries(store, { now: new Date().toISOString(), max: WEBHOOK_BATCH });
    const delivered = sent.filter((s) => s.status === 'delivered').length;
    if (sent.length) console.log(`  ↗ webhook deliveries: ${delivered}/${sent.length} delivered`);
  }
};

await runWorker(store, {
  intervalMs: POLL_MS,
  staleAfterMs: STALE_AFTER_MS,
  signal: controller.signal,
  beforeClaim: SCHEDULER_ENABLED || WEBHOOKS_ENABLED ? tick : undefined,
  onProcessed: (run) =>
    console.log(`  ✓ ${run.id} → ${run.status}${run.verdict ? ` (${run.verdict})` : ''}`),
  onRecovered: (n) =>
    console.log(`  ↺ re-queued ${n} orphaned run${n === 1 ? '' : 's'} stuck in 'running'`),
});

await driver.close?.();
console.log('[worker] stopped.');

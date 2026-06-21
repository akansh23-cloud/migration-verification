// scheduler.js (module)
// The schedule ticker. It NEVER executes a verification: a tick only finds DUE,
// enabled schedules and ENQUEUES a run for each onto the SAME global worker
// queue (store.createRun -> a 'pending' verification_runs row). The existing
// worker (worker.js) claims and runs them through the one deterministic engine
// pipeline, producing the identical evidence bundle. There is deliberately no
// second execution path — scheduling decides only WHEN a run is enqueued.
//
// Each firing is recorded on the immutable audit log (schedule.triggered),
// targeting the enqueued run, so the trail (and the run's compliance pack) shows
// the run was machine-triggered and by which schedule.
//
// Split like the worker:
//   processDueSchedules(store, opts) — ONE pass: drain all currently-due
//     schedules, enqueue + audit each. No timers; easy to unit-test.
//   runScheduler(store, opts)        — the long-running loop the standalone
//     process uses: tick, then poll every intervalMs, until aborted.

import { AUDIT_ACTIONS } from './audit.js';

/**
 * Enqueue a run for every schedule that is due at `now`. Each claim is atomic
 * and advances the schedule's next_run_at, so a schedule fires at most once per
 * tick and concurrent ticks cannot double-enqueue.
 * @param {object} store               base (workspace-agnostic) store
 * @param {object} [opts]
 * @param {string} [opts.now]          ISO timestamp to evaluate "due" against (default: now)
 * @param {number} [opts.max]          safety cap on schedules fired per pass (default 1000)
 * @param {object} [opts.actor]        audit actor override (default: the 'system' scheduler)
 * @returns {Promise<Array<{scheduleId:string, runId:string, workspaceId:string}>>}
 */
export async function processDueSchedules(store, { now = new Date().toISOString(), max = 1000, actor } = {}) {
  const fired = [];
  for (let i = 0; i < max; i++) {
    // GLOBAL atomic claim across tenants (advances next_run_at past `now`).
    const sch = await store.claimDueSchedule(now);
    if (!sch) break;

    // Scope the enqueue + audit to the schedule's own workspace.
    const scoped = store.forWorkspace(sch.workspace_id);
    // Enqueue exactly like POST /api/table-pairs/:id/runs: a 'pending' run that
    // carries the schedule's engine override (if any). The worker does the rest.
    const run = await scoped.createRun({
      projectId: sch.project_id,
      tablePairId: sch.table_pair_id,
      engine: sch.engine || null,
    });

    // Audit the firing against the enqueued run (fail-closed — awaited).
    await scoped.appendAuditEntry({
      ...(actor || { actorType: 'system', actorId: null, actorSubject: 'scheduler' }),
      action: AUDIT_ACTIONS.SCHEDULE_TRIGGERED,
      targetType: 'run',
      targetId: run.id,
      metadata: { scheduleId: sch.id, tablePairId: sch.table_pair_id, kind: sch.kind, engine: sch.engine || null },
    });

    fired.push({ scheduleId: sch.id, runId: run.id, workspaceId: sch.workspace_id });
  }
  return fired;
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

/**
 * Run the scheduler as its OWN loop until `signal` aborts: tick, then poll every
 * `intervalMs`. This is the primitive for a DEDICATED scheduler process (e.g. a
 * separate container, or a Postgres deployment with its own pooled connection).
 *
 * The bundled `npm run worker` process does NOT use this — it ticks the
 * scheduler on the worker's own loop (worker.js `beforeClaim` hook) so a
 * scheduler claim and a run claim never overlap on a single SQLite connection.
 * Use this only when running the scheduler independently of the run worker.
 *
 * @param {object} store
 * @param {object} [opts]
 * @param {number} [opts.intervalMs]   poll cadence (default 30s)
 * @param {AbortSignal} [opts.signal]  stop signal
 * @param {Function} [opts.onFired]    called with the array of firings each tick (when non-empty)
 */
export async function runScheduler(store, { intervalMs = 30 * 1000, signal, onFired } = {}) {
  while (!signal?.aborted) {
    try {
      const fired = await processDueSchedules(store, { now: new Date().toISOString() });
      if (fired.length) onFired?.(fired);
    } catch (e) {
      console.error('[scheduler] tick error:', e?.message || e);
    }
    if (signal?.aborted) break;
    await sleep(intervalMs, signal);
  }
}

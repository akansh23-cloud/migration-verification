// test/schedule.test.js
// The scheduling + run-history foundation (the base 13/15/18 reuse). Three
// layers, none of which may touch the deterministic engine:
//
//   (A) PURE cadence math (schedule.js): cron/interval validation + next-fire
//       computation, evaluated in UTC, strictly AFTER the reference instant.
//   (B) STORE + scheduler (no server): the atomic, idempotent due-claim; a due
//       schedule enqueues EXACTLY ONE run that the existing worker completes
//       deterministically (identical evidenceHash to a manually-triggered run);
//       disabling stops firing; concurrent ticks never double-enqueue; the
//       paginated run history returns STORED authoritative totals newest-first.
//   (C) HTTP with auth ON: schedule management is RBAC-gated (schedule:manage)
//       and audited; the history endpoint returns stored totals; an end-to-end
//       scheduled fire goes through the same worker and is recorded.
//
// The harness import MUST be first: it sets the auth/master secrets before any
// app module reads config. The store/pure layers ignore auth (no server).

import { freshAuthApp, provision, addMember, completedRun } from './_harness4.js';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createPgliteDriver } from './helpers/pglite-driver.js';
import { processNextRun } from '../src/worker.js';
import { processDueSchedules } from '../src/scheduler.js';
import { AUDIT_ACTIONS } from '../src/audit.js';
import {
  normalizeScheduleSpec, computeNextRunAt, parseCron, MIN_INTERVAL_MS,
} from '../src/schedule.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A table pair whose broken target yields a stable FAIL verdict (same fixtures
// the other suites use), so a completed run has authoritative totals + a hash.
const PAIR = {
  name: 'pair',
  source: { type: 'csv', path: 'packages/verification-engine/examples/source.csv' },
  target: { type: 'csv', path: 'packages/verification-engine/examples/target_broken.csv' },
  keyColumns: ['id'],
  rules: { columnTypes: { id: 'NUMBER(10)', amount: 'NUMBER(12,2)' } },
};

// Build a fresh default-workspace store + a project + a table pair (no server).
async function freshStoreWithPair() {
  const store = createStore(await openDb(':memory:'));
  const project = await store.createProject({ name: 'Sched Proj' });
  const tp = await store.createTablePair(project.id, PAIR);
  return { store, project, tp };
}

const pastIso = (msAgo = 1000) => new Date(Date.now() - msAgo).toISOString();

// ---------------------------------------------------------------------------
// (A) pure cadence math
// ---------------------------------------------------------------------------

test('schedule spec validation: bad kind / interval / cron are rejected; valid specs normalise', () => {
  assert.throws(() => normalizeScheduleSpec({ kind: 'nope' }), /kind/);
  assert.throws(() => normalizeScheduleSpec({ kind: 'interval', intervalMs: 1000 }), /intervalMs/); // below the floor
  assert.throws(() => normalizeScheduleSpec({ kind: 'cron', cron: '* * * *' }), /5 fields/); // too few fields
  assert.throws(() => normalizeScheduleSpec({ kind: 'cron', cron: '99 * * * *' }), /minute/); // out of range

  assert.deepEqual(
    normalizeScheduleSpec({ kind: 'interval', intervalMs: MIN_INTERVAL_MS }),
    { kind: 'interval', cronExpr: null, intervalMs: MIN_INTERVAL_MS }
  );
  assert.deepEqual(
    normalizeScheduleSpec({ kind: 'cron', cron: '*/15 * * * *' }),
    { kind: 'cron', cronExpr: '*/15 * * * *', intervalMs: null }
  );
});

test('computeNextRunAt: interval adds the cadence exactly', () => {
  assert.equal(
    computeNextRunAt({ kind: 'interval', intervalMs: 60_000 }, '2025-01-01T00:00:00.000Z'),
    '2025-01-01T00:01:00.000Z'
  );
});

test('computeNextRunAt: cron is UTC, strictly after the reference instant', () => {
  // */15 from 00:00 -> next quarter STRICTLY after (00:00 itself does not count)
  assert.equal(
    computeNextRunAt({ kind: 'cron', cronExpr: '*/15 * * * *' }, '2025-01-01T00:00:00.000Z'),
    '2025-01-01T00:15:00.000Z'
  );
  // daily midnight: from mid-day -> next 00:00
  assert.equal(
    computeNextRunAt({ kind: 'cron', cronExpr: '0 0 * * *' }, '2025-01-01T12:34:56.000Z'),
    '2025-01-02T00:00:00.000Z'
  );
  // an exact match returns the NEXT occurrence, not the same minute
  assert.equal(
    computeNextRunAt({ kind: 'cron', cronExpr: '0 0 * * *' }, '2025-01-01T00:00:00.000Z'),
    '2025-01-02T00:00:00.000Z'
  );
  // day-of-week: Mondays 09:30. 2025-01-01 is a Wednesday -> Monday 2025-01-06.
  assert.equal(
    computeNextRunAt({ kind: 'cron', cronExpr: '30 9 * * 1' }, '2025-01-01T00:00:00.000Z'),
    '2025-01-06T09:30:00.000Z'
  );
  // day-of-month OR day-of-week (both restricted): "00:00 on the 1st OR Monday".
  // From Wed 2025-01-01 the next Monday (Jan 6) beats the next 1st (Feb 1).
  assert.equal(
    computeNextRunAt({ kind: 'cron', cronExpr: '0 0 1 * 1' }, '2025-01-01T00:00:00.000Z'),
    '2025-01-06T00:00:00.000Z'
  );
  // sanity: parseCron accepts ranges + steps together
  assert.doesNotThrow(() => parseCron('0-30/10 9-17 * * 1-5'));
});

// ---------------------------------------------------------------------------
// (B) store + scheduler (no server)
// ---------------------------------------------------------------------------

test('claimDueSchedule: atomically claims a due schedule and advances it past now', async () => {
  const { store, project, tp } = await freshStoreWithPair();
  const sch = await store.createSchedule({
    projectId: project.id, tablePairId: tp.id,
    kind: 'interval', intervalMs: 60_000, enabled: true, nextRunAt: pastIso(),
  });

  const now = new Date().toISOString();
  const claimed = await store.claimDueSchedule(now);
  assert.ok(claimed, 'a due schedule is claimed');
  assert.equal(claimed.id, sch.id);

  const after = await store.getSchedule(sch.id);
  assert.ok(after.next_run_at > now, 'next_run_at advanced strictly past now');
  assert.ok(after.last_run_at, 'last_run_at stamped');

  // No longer due: a second claim at the same instant returns nothing.
  assert.equal(await store.claimDueSchedule(now), null);
});

test('claimDueSchedule: re-claiming a fired schedule at the same instant is idempotent (no second claim)', async () => {
  const { store, project, tp } = await freshStoreWithPair();
  await store.createSchedule({
    projectId: project.id, tablePairId: tp.id,
    kind: 'interval', intervalMs: 60_000, enabled: true, nextRunAt: pastIso(),
  });
  const now = new Date().toISOString();
  assert.ok(await store.claimDueSchedule(now), 'first claim wins');
  assert.equal(await store.claimDueSchedule(now), null, 'second claim at the same instant finds nothing');
  assert.equal(await store.claimDueSchedule(now), null, 'and stays idempotent on further re-ticks');
});

test('[postgres] concurrent claimDueSchedule yields exactly one winner (FOR UPDATE SKIP LOCKED)', async () => {
  const store = createStore(await createPgliteDriver());
  const project = await store.createProject({ name: 'PG Sched' });
  const tp = await store.createTablePair(project.id, PAIR);
  await store.createSchedule({
    projectId: project.id, tablePairId: tp.id,
    kind: 'interval', intervalMs: 3_600_000, enabled: true, nextRunAt: pastIso(),
  });
  const now = new Date().toISOString();
  const [a, b] = await Promise.all([store.claimDueSchedule(now), store.claimDueSchedule(now)]);
  assert.equal([a, b].filter(Boolean).length, 1, 'the idempotent claim lets exactly one tick win');
});

test('a due schedule enqueues EXACTLY ONE run that completes deterministically + is audited', async () => {
  const { store, project, tp } = await freshStoreWithPair();
  const sch = await store.createSchedule({
    projectId: project.id, tablePairId: tp.id,
    kind: 'interval', intervalMs: 3_600_000, enabled: true, nextRunAt: pastIso(),
  });

  const fired = await processDueSchedules(store, { now: new Date().toISOString() });
  assert.equal(fired.length, 1, 'exactly one schedule fired');
  assert.equal(fired[0].scheduleId, sch.id);
  assert.equal(await store.pendingRunCount(), 1, 'exactly one pending run was enqueued');

  // The SAME deterministic worker executes it (no separate execution path).
  const done = await processNextRun(store);
  assert.equal(done.id, fired[0].runId);
  assert.equal(done.status, 'completed');
  assert.equal(done.verdict, 'FAIL');
  assert.match(done.evidence_hash, /^sha256:[0-9a-f]{64}$/);

  // Determinism: a manually-triggered run on the same pair yields the SAME hash.
  const manual = await store.createRun({ projectId: project.id, tablePairId: tp.id });
  const manualDone = await processNextRun(store);
  assert.equal(manualDone.id, manual.id);
  assert.equal(manualDone.evidence_hash, done.evidence_hash, 'identical inputs => identical evidenceHash');

  // The firing is recorded against the enqueued run.
  const audit = await store.listAuditEntries({
    action: AUDIT_ACTIONS.SCHEDULE_TRIGGERED, targetType: 'run', targetId: fired[0].runId,
  });
  assert.equal(audit.length, 1);
  assert.equal(JSON.parse(audit[0].metadata_json).scheduleId, sch.id);
});

test('disabling a schedule stops it firing', async () => {
  const { store, project, tp } = await freshStoreWithPair();
  const sch = await store.createSchedule({
    projectId: project.id, tablePairId: tp.id,
    kind: 'interval', intervalMs: 60_000, enabled: true, nextRunAt: pastIso(),
  });
  await store.updateSchedule(sch.id, { enabled: false });

  assert.equal(await store.claimDueSchedule(new Date().toISOString()), null);
  const fired = await processDueSchedules(store, { now: new Date().toISOString() });
  assert.equal(fired.length, 0, 'a disabled schedule never fires');
  assert.equal(await store.pendingRunCount(), 0);
});

test('scheduler ticks are idempotent: re-ticking a fired schedule enqueues nothing more', async () => {
  const { store, project, tp } = await freshStoreWithPair();
  await store.createSchedule({
    projectId: project.id, tablePairId: tp.id,
    kind: 'interval', intervalMs: 3_600_000, enabled: true, nextRunAt: pastIso(),
  });
  const now = new Date().toISOString();
  const first = await processDueSchedules(store, { now });
  const second = await processDueSchedules(store, { now });
  assert.equal(first.length, 1, 'first tick fires once');
  assert.equal(second.length, 0, 're-tick fires nothing (next_run_at already advanced)');
  assert.equal(await store.pendingRunCount(), 1, 'exactly one pending run total');
});

test('[postgres] concurrent scheduler ticks do NOT double-enqueue', async () => {
  const store = createStore(await createPgliteDriver());
  const project = await store.createProject({ name: 'PG Tick' });
  const tp = await store.createTablePair(project.id, PAIR);
  await store.createSchedule({
    projectId: project.id, tablePairId: tp.id,
    kind: 'interval', intervalMs: 3_600_000, enabled: true, nextRunAt: pastIso(),
  });
  const now = new Date().toISOString();
  const [f1, f2] = await Promise.all([
    processDueSchedules(store, { now }),
    processDueSchedules(store, { now }),
  ]);
  assert.equal(f1.length + f2.length, 1, 'one due schedule -> one firing across racing ticks');
  assert.equal(await store.pendingRunCount(), 1, 'exactly one pending run enqueued');
});

test('run history: newest-first, paginated, with STORED authoritative totals (never recomputed)', async () => {
  const { store, project, tp } = await freshStoreWithPair();

  // Three completed runs; small gaps so created_at strictly increases.
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const r = await store.createRun({ projectId: project.id, tablePairId: tp.id });
    await processNextRun(store);
    ids.push(r.id);
    await sleep(5);
  }

  assert.equal(await store.countRunsByTablePair(tp.id), 3);

  const page1 = await store.listRunHistory(tp.id, { limit: 2 });
  assert.equal(page1.length, 2);
  // Newest-first: the two most-recently-created runs, in descending order.
  assert.equal(page1[0].id, ids[2]);
  assert.equal(page1[1].id, ids[1]);
  // Authoritative totals come straight from the stored row — not recomputed.
  assert.equal(page1[0].verdict, 'FAIL');
  assert.equal(typeof page1[0].source_row_count, 'number');
  assert.match(page1[0].evidence_hash, /^sha256:[0-9a-f]{64}$/);

  const page2 = await store.listRunHistory(tp.id, { limit: 2, offset: 2 });
  assert.equal(page2.length, 1);
  assert.equal(page2[0].id, ids[0]); // the oldest
});

// ---------------------------------------------------------------------------
// (C) HTTP with auth ON
// ---------------------------------------------------------------------------

test('schedules (HTTP): create/list/patch are RBAC-gated (schedule:manage) and audited', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call } = app;

    // owner creates an interval schedule
    const created = await call(`/api/table-pairs/${ctx.tp.id}/schedules`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { kind: 'interval', intervalMs: 3_600_000 },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.enabled, true);
    assert.equal(created.body.intervalMs, 3_600_000);
    assert.ok(created.body.nextRunAt, 'a first-fire time was computed');
    const scheduleId = created.body.id;

    // engineer may also manage (schedule:manage is the engineer seat)
    const engineerTok = await addMember(app, ctx, 'eng-sched', 'engineer');
    const byEng = await call(`/api/table-pairs/${ctx.tp.id}/schedules`, {
      method: 'POST', token: engineerTok, ws: ctx.ws.id, body: { kind: 'cron', cron: '0 2 * * *' },
    });
    assert.equal(byEng.status, 201);

    // viewer may READ schedules but NOT manage them
    const viewerTok = await addMember(app, ctx, 'view-sched', 'viewer');
    assert.equal((await call(`/api/table-pairs/${ctx.tp.id}/schedules`, { token: viewerTok, ws: ctx.ws.id })).status, 200);
    assert.equal((await call(`/api/table-pairs/${ctx.tp.id}/schedules`, {
      method: 'POST', token: viewerTok, ws: ctx.ws.id, body: { kind: 'interval', intervalMs: 60_000 },
    })).status, 403);
    assert.equal((await call(`/api/schedules/${scheduleId}`, {
      method: 'PATCH', token: viewerTok, ws: ctx.ws.id, body: { enabled: false },
    })).status, 403);

    // owner disables it
    const disabled = await call(`/api/schedules/${scheduleId}`, {
      method: 'PATCH', token: ctx.ownerToken, ws: ctx.ws.id, body: { enabled: false },
    });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.body.enabled, false);

    // bad cadence -> 400
    assert.equal((await call(`/api/table-pairs/${ctx.tp.id}/schedules`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { kind: 'cron', cron: 'not a cron' },
    })).status, 400);

    // create + disable are on the immutable audit trail
    const entries = await ctx.base.forWorkspace(ctx.ws.id).listAuditEntries({ targetType: 'schedule', order: 'asc' });
    const actions = entries.map((e) => e.action);
    assert.ok(actions.includes(AUDIT_ACTIONS.SCHEDULE_CREATED), 'schedule.created audited');
    assert.ok(actions.includes(AUDIT_ACTIONS.SCHEDULE_DISABLED), 'schedule.disabled audited');
  } finally { app.srv.close(); }
});

test('run history (HTTP): returns stored totals; readable by any run:read role', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call } = app;

    const runId = await completedRun(app, ctx, ctx.ownerToken);

    const hist = await call(`/api/table-pairs/${ctx.tp.id}/runs`, { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(hist.status, 200);
    assert.equal(hist.body.total, 1);
    assert.equal(hist.body.runs.length, 1);
    assert.equal(hist.body.runs[0].id, runId);
    assert.equal(hist.body.runs[0].verdict, 'FAIL');
    assert.equal(typeof hist.body.runs[0].sourceRowCount, 'number');
    assert.match(hist.body.runs[0].evidenceHash, /^sha256:[0-9a-f]{64}$/);

    // a viewer (run:read) can read history too
    const viewerTok = await addMember(app, ctx, 'view-hist', 'viewer');
    assert.equal((await call(`/api/table-pairs/${ctx.tp.id}/runs`, { token: viewerTok, ws: ctx.ws.id })).status, 200);
  } finally { app.srv.close(); }
});

test('end-to-end (HTTP + worker): a due schedule fires through the same worker and is recorded', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call } = app;

    // create a schedule already due (explicit past first-fire)
    const created = await call(`/api/table-pairs/${ctx.tp.id}/schedules`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { kind: 'interval', intervalMs: 3_600_000, nextRunAt: pastIso() },
    });
    assert.equal(created.status, 201);
    const scheduleId = created.body.id;

    // tick (uses the base store, like the standalone worker process) then drain
    const fired = await processDueSchedules(ctx.base, { now: new Date().toISOString() });
    assert.equal(fired.length, 1);
    await processNextRun(ctx.base);

    // the scheduled run completed via the normal path
    const run = await call(`/api/runs/${fired[0].runId}`, { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(run.status, 200);
    assert.equal(run.body.status, 'completed');
    assert.equal(run.body.verdict, 'FAIL');

    // the schedule advanced (lastRunAt stamped, nextRunAt now in the future)
    const after = await call(`/api/schedules/${scheduleId}`, { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.ok(after.body.lastRunAt, 'lastRunAt stamped');
    assert.ok(after.body.nextRunAt > new Date().toISOString(), 'nextRunAt rolled forward');

    // and the firing shows in the run's history + audit trail
    const hist = await call(`/api/table-pairs/${ctx.tp.id}/runs`, { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.ok(hist.body.runs.some((r) => r.id === fired[0].runId));
  } finally { app.srv.close(); }
});

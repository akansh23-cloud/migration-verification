// test/trigger.test.js
// Pipeline-trigger idempotency (Phase 5, #13): triggering a verification from
// CI / an orchestrator must be EXACTLY-ONCE under retries, while ordinary and
// scheduled (F3) triggers are untouched and the deterministic engine is never
// in the path. Layers, mirroring the other suites:
//
//   (A) STORE (no server), on BOTH SQLite and Postgres(pglite): a key dedups to
//       one run; concurrent same-key triggers resolve to ONE run; a stale key
//       (older than the window) is released so a fresh run can start; no key is
//       the unchanged createRun path.
//   (B) HTTP open-mode: the Idempotency-Key header (and body fallback) makes a
//       repeat return the SAME run (200 + Idempotent-Replayed) vs a fresh enqueue
//       (202); an over-long key is rejected.
//   (C) HTTP auth-ON: triggering is RBAC-gated (run:create) for a SCOPED API KEY
//       (the CI caller), a key lacking it is 403, the run executes through the
//       UNCHANGED worker to an authoritative verdict + evidenceHash, and a
//       replayed trigger writes NO second run.triggered audit entry.
//   (D) A SCHEDULED fire still enqueues via the plain createRun path (no key) and
//       completes — idempotent triggers do not interfere with F3.
//
// The harness import MUST be first (sets auth/master secrets before config reads
// them). Store + open-mode layers force their own auth mode explicitly.

import { freshAuthApp, provision } from './_harness4.js';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createStore, publicRun } from '../src/store.js';
import { createServer } from '../src/server.js';
import { createPgliteDriver } from './helpers/pglite-driver.js';
import { processNextRun } from '../src/worker.js';
import { processDueSchedules } from '../src/scheduler.js';
import { AUDIT_ACTIONS } from '../src/audit.js';

const PAIR = {
  name: 'pair',
  source: { type: 'csv', path: 'packages/verification-engine/examples/source.csv' },
  target: { type: 'csv', path: 'packages/verification-engine/examples/target_broken.csv' },
  keyColumns: ['id'],
  rules: { columnTypes: { id: 'NUMBER(10)', amount: 'NUMBER(12,2)' } },
};

async function seed(driver) {
  const store = createStore(driver);
  const project = await store.createProject({ name: 'Trig Proj' });
  const tp = await store.createTablePair(project.id, PAIR);
  return { store, project, tp, driver };
}

// ---------------------------------------------------------------------------
// (A) store-level idempotency — SQLite + Postgres(pglite) parity
// ---------------------------------------------------------------------------

async function storeIdempotencyChecks(label, driver) {
  const { store, project, tp } = await seed(driver);

  // no key => the unchanged createRun path: always a new run.
  const a = await store.createRunIdempotent({ projectId: project.id, tablePairId: tp.id });
  const b = await store.createRunIdempotent({ projectId: project.id, tablePairId: tp.id });
  assert.notEqual(a.run.id, b.run.id, `${label}: keyless triggers are distinct`);
  assert.equal(a.deduplicated, false);
  assert.equal(b.deduplicated, false);

  // same key => one run; the second is a replay (dedupe never expires by default).
  const k = 'ci:commit-abc123:verify';
  const c = await store.createRunIdempotent({ projectId: project.id, tablePairId: tp.id, idempotencyKey: k });
  const d = await store.createRunIdempotent({ projectId: project.id, tablePairId: tp.id, idempotencyKey: k });
  assert.equal(c.run.id, d.run.id, `${label}: same key -> same run`);
  assert.equal(c.deduplicated, false);
  assert.equal(d.deduplicated, true);
  assert.equal(publicRun(c.run).idempotencyKey, k, `${label}: publicRun exposes the key`);
  assert.equal(await store.countRunsByTablePair(tp.id), 3, `${label}: 2 keyless + 1 keyed = 3 runs (no duplicate)`);

  // concurrent same-key triggers (8 at once) => exactly ONE run, ONE creator.
  const k2 = 'airflow:dag:task:2026-06-21T00:00';
  const many = await Promise.all(Array.from({ length: 8 }, () =>
    store.createRunIdempotent({ projectId: project.id, tablePairId: tp.id, idempotencyKey: k2, windowMs: 60_000 })));
  assert.equal(new Set(many.map((r) => r.run.id)).size, 1, `${label}: concurrent same key -> 1 run`);
  assert.equal(many.filter((r) => !r.deduplicated).length, 1, `${label}: exactly one creator`);

  // windowed reuse: once the held run is older than the window, the key is
  // released and the next trigger starts a fresh run (newest run holds the key).
  const k3 = 'nightly:2026-06-20';
  const first = await store.createRunIdempotent({ projectId: project.id, tablePairId: tp.id, idempotencyKey: k3, windowMs: 60_000 });
  await driver.run('UPDATE verification_runs SET created_at = ? WHERE id = ?',
    [new Date(Date.now() - 10 * 60 * 1000).toISOString(), first.run.id]);
  const second = await store.createRunIdempotent({ projectId: project.id, tablePairId: tp.id, idempotencyKey: k3, windowMs: 60_000 });
  assert.notEqual(second.run.id, first.run.id, `${label}: stale key -> fresh run`);
  assert.equal(second.deduplicated, false);
  assert.equal((await store.getRunByIdempotencyKey(k3)).id, second.run.id, `${label}: newest run holds the key`);
  const released = await store.getRun(first.run.id);
  assert.equal(released.idempotency_key, null, `${label}: the released run is retained, key cleared`);
}

test('store idempotency (SQLite): dedupe, concurrency, windowed reuse', async () => {
  await storeIdempotencyChecks('sqlite', await openDb(':memory:'));
});

test('store idempotency (Postgres/pglite): same guarantees on the production SQL path', async () => {
  await storeIdempotencyChecks('pglite', await createPgliteDriver());
});

// ---------------------------------------------------------------------------
// (B) HTTP open-mode: header + body key, status codes, replay header, validation
// ---------------------------------------------------------------------------

async function openApp() {
  const base = createStore(await openDb(':memory:'));
  const app = createServer(base, { authEnabled: false });
  const srv = await new Promise((r) => { const x = app.listen(0, () => r(x)); });
  const root = `http://127.0.0.1:${srv.address().port}`;
  const project = await base.createProject({ name: 'Open Proj' });
  const tp = await base.createTablePair(project.id, PAIR);
  const post = async (key, { inBody = false } = {}) => {
    const headers = { 'Content-Type': 'application/json', 'X-Workspace-Id': 'ws_default' };
    if (key && !inBody) headers['Idempotency-Key'] = key;
    const body = inBody && key ? { idempotencyKey: key } : {};
    const r = await fetch(`${root}/api/table-pairs/${tp.id}/runs`, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: JSON.parse(text), replayed: r.headers.get('idempotent-replayed'), echoed: r.headers.get('idempotency-key') };
  };
  return { base, srv, root, tp, post };
}

test('HTTP: Idempotency-Key header replays the same run (202 create, 200 replay)', async () => {
  const app = await openApp();
  try {
    const first = await app.post('deploy-42');
    assert.equal(first.status, 202, 'fresh enqueue is 202 Accepted');
    assert.equal(first.replayed, null);
    assert.equal(first.echoed, 'deploy-42', 'the key is echoed back');
    assert.equal(first.body.idempotencyKey, 'deploy-42');

    const replay = await app.post('deploy-42');
    assert.equal(replay.status, 200, 'replay is 200 OK');
    assert.equal(replay.replayed, 'true', 'the replay is flagged');
    assert.equal(replay.body.id, first.body.id, 'same run, no duplicate');

    const other = await app.post('deploy-43');
    assert.equal(other.status, 202);
    assert.notEqual(other.body.id, first.body.id, 'a different key is a different run');
  } finally { await new Promise((r) => app.srv.close(r)); }
});

test('HTTP: the idempotency key may also arrive in the body', async () => {
  const app = await openApp();
  try {
    const first = await app.post('body-key-1', { inBody: true });
    assert.equal(first.status, 202);
    const replay = await app.post('body-key-1', { inBody: true });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.id, first.body.id);
  } finally { await new Promise((r) => app.srv.close(r)); }
});

test('HTTP: an over-long idempotency key is rejected (400)', async () => {
  const app = await openApp();
  try {
    const res = await app.post('x'.repeat(256));
    assert.equal(res.status, 400);
  } finally { await new Promise((r) => app.srv.close(r)); }
});

// ---------------------------------------------------------------------------
// (C) auth-ON: scoped API key (the CI caller), RBAC, end-to-end, single audit
// ---------------------------------------------------------------------------

// Mint a workspace-bound API key with the given scopes (as the owner).
async function mintKey(app, ctx, scopes) {
  const res = await app.call('/api/api-keys', {
    method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { name: `ci-${scopes.join('-')}`, scopes },
  });
  assert.equal(res.status, 201, `mint key: ${res.text}`);
  return res.body.key; // raw key, shown once
}

test('auth-ON: a run:create-scoped API key triggers idempotently; end-to-end FAIL + single audit', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const ciKey = await mintKey(app, ctx, ['run:create', 'run:read', 'evidence:read']);

    // A CI key carries its own workspace, so it needs no X-Workspace-Id; the key
    // authorizes by scope (run:create), not a role.
    const trigger = async (idem) => app.call(`/api/table-pairs/${ctx.tp.id}/runs`, {
      method: 'POST', token: ciKey, body: {}, headers: { 'Idempotency-Key': idem },
    });

    const first = await trigger('ci-run-1');
    assert.equal(first.status, 202, `first trigger: ${first.text}`);
    const replay = await trigger('ci-run-1');
    assert.equal(replay.status, 200, 'retry replays');
    assert.equal(replay.body.id, first.body.id, 'same key -> same run');

    // Drive the unchanged worker; the verdict + evidenceHash are authoritative.
    await processNextRun(ctx.base);
    const done = (await app.call(`/api/runs/${first.body.id}`, { token: ciKey })).body;
    assert.equal(done.status, 'completed');
    assert.equal(done.verdict, 'FAIL', 'broken target -> FAIL from the engine');
    assert.match(done.evidenceHash, /^sha256:[0-9a-f]{64}$/);

    // Exactly ONE run.triggered audit entry for this run (the replay added none).
    const scoped = ctx.base.forWorkspace(ctx.ws.id);
    const triggered = await scoped.listAuditEntries({ action: AUDIT_ACTIONS.RUN_TRIGGERED, targetType: 'run', targetId: first.body.id, limit: 100 });
    assert.equal(triggered.length, 1, 'a replay must not write a second run.triggered');
  } finally { app.srv.close(); }
});

test('auth-ON: an API key WITHOUT run:create cannot trigger (403)', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const roKey = await mintKey(app, ctx, ['run:read', 'evidence:read']); // read-only
    const res = await app.call(`/api/table-pairs/${ctx.tp.id}/runs`, {
      method: 'POST', token: roKey, body: {}, headers: { 'Idempotency-Key': 'nope' },
    });
    assert.equal(res.status, 403, 'run:create is required to trigger');
    assert.equal(res.body.details?.requiredPermission, 'run:create');
  } finally { app.srv.close(); }
});

// The Idempotency-Key header must reach the route -> requires a custom call that
// passes headers. freshAuthApp().call accepts a headers override below.

// ---------------------------------------------------------------------------
// (D) scheduled runs reuse F3 and are unaffected by trigger idempotency
// ---------------------------------------------------------------------------

test('scheduled fire still enqueues via the plain path and completes (F3 untouched)', async () => {
  const store = createStore(await openDb(':memory:'));
  const project = await store.createProject({ name: 'Sched Proj' });
  const tp = await store.createTablePair(project.id, PAIR);
  const sch = await store.createSchedule({
    projectId: project.id, tablePairId: tp.id, kind: 'interval', intervalMs: 60_000, enabled: true,
    nextRunAt: new Date(Date.now() - 1000).toISOString(),
  });
  const fired = await processDueSchedules(store, { now: new Date().toISOString() });
  assert.equal(fired.length, 1, 'the due schedule enqueues exactly one run');
  const runId = fired[0].runId;

  // The enqueued run carries NO idempotency key (scheduling uses createRun).
  const enqueued = await store.getRun(runId);
  assert.equal(enqueued.idempotency_key, null, 'a scheduled run has no idempotency key');

  await processNextRun(store);
  const done = await store.getRun(runId);
  assert.equal(done.status, 'completed');
  assert.equal(done.verdict, 'FAIL');
  assert.match(done.evidence_hash, /^sha256:/);
});

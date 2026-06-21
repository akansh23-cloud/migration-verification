// test/api.test.js
// Integration tests over the real Express app with an in-memory metadata DB.
// We boot the server on an ephemeral port and drive it with fetch — the same
// path a client takes. Covers the brief's required cases:
//   health, project creation, table-pair creation, run creation (FAIL verdict),
//   findings persistence, report-path persistence, and the hard rule that raw
//   credentials never appear in any API response.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createServer } from '../src/server.js';
import { processNextRun } from '../src/worker.js';

let server;
let base;
let store; // the same store the server uses, so tests can drive the worker

before(async () => {
  const db = await openDb(':memory:');
  store = createStore(db);
  const app = createServer(store);
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  const { port } = server.address();
  base = `http://127.0.0.1:${port}`;
});

after(() => {
  server?.close();
});

const json = (path, opts) => fetch(base + path, opts).then(async (r) => ({ status: r.status, body: await r.json() }));
const postJson = (path, data) =>
  json(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });

// ---- 4. API health ----
test('GET /api/health reports ok + engine version', async () => {
  const { status, body } = await json('/api/health');
  assert.equal(status, 200);
  assert.equal(body.status, 'ok');
  assert.equal(body.db, 'ok');
  assert.match(body.engineVersion, /^\d+\.\d+\.\d+/);
});

// ---- 5. project creation ----
test('project creation + validation + fetch', async () => {
  const bad = await postJson('/api/projects', {});
  assert.equal(bad.status, 400);

  const created = await postJson('/api/projects', { name: 'Acme DW Cutover', description: 'Q3' });
  assert.equal(created.status, 201);
  assert.ok(created.body.id);
  assert.equal(created.body.name, 'Acme DW Cutover');
  assert.equal(created.body.stats.runCount, 0);

  const fetched = await json(`/api/projects/${created.body.id}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.id, created.body.id);

  const missing = await json('/api/projects/proj_does_not_exist');
  assert.equal(missing.status, 404);
});

// ---- 6. table pair creation ----
test('table-pair creation under a project', async () => {
  const project = (await postJson('/api/projects', { name: 'TP Project' })).body;

  const created = await postJson(`/api/projects/${project.id}/table-pairs`, {
    name: 'orders',
    source: { type: 'csv', path: 'packages/verification-engine/examples/source.csv' },
    target: { type: 'csv', path: 'packages/verification-engine/examples/target_broken.csv' },
    keyColumns: ['id'],
    rules: {},
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.source.type, 'csv');
  assert.deepEqual(created.body.keyColumns, ['id']);

  const listed = await json(`/api/projects/${project.id}/table-pairs`);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.length, 1);

  // bad descriptor type rejected
  const bad = await postJson(`/api/projects/${project.id}/table-pairs`, {
    name: 'bad',
    source: { type: 'mysql', path: 'x' },
    target: { type: 'csv', path: 'y' },
  });
  assert.equal(bad.status, 400);
});

// ---- 7/8/9. run creation (FAIL), findings persistence, report-path persistence ----
test('run on broken target yields FAIL with findings, evidence hash, and report', async () => {
  const project = (await postJson('/api/projects', { name: 'Run Project' })).body;
  const tp = (await postJson(`/api/projects/${project.id}/table-pairs`, {
    name: 'transactions',
    source: { type: 'csv', path: 'packages/verification-engine/examples/source.csv' },
    target: { type: 'csv', path: 'packages/verification-engine/examples/target_broken.csv' },
    keyColumns: ['id'],
    rules: {
      columnTypes: {
        id: 'NUMBER(10)', source_system: 'VARCHAR(20)', received_at: 'TIMESTAMP_NTZ',
        amount: 'NUMBER(12,2)', score: 'FLOAT', payload: 'VARCHAR(16777216)',
      },
    },
  })).body;

  // POST only enqueues now: 202 + a pending run with no verdict yet.
  const enqueued = await postJson(`/api/table-pairs/${tp.id}/runs`, {});
  assert.equal(enqueued.status, 202);
  assert.equal(enqueued.body.status, 'pending');
  assert.equal(enqueued.body.verdict, null);
  assert.equal(enqueued.body.startedAt, null);

  // The worker (same store as the server) claims and executes it.
  const processed = await processNextRun(store);
  assert.equal(processed.id, enqueued.body.id);

  const run = (await json(`/api/runs/${enqueued.body.id}`)).body;
  assert.equal(run.status, 'completed');
  assert.equal(run.verdict, 'FAIL');
  assert.ok(run.startedAt, 'worker stamped started_at');
  assert.ok(run.completedAt, 'completed_at recorded');

  // counts come straight from the engine; broken target has a known shape
  assert.equal(run.sourceRowCount, 300);
  assert.equal(run.targetRowCount, 300);
  assert.equal(run.matchedRows, 292);
  assert.equal(run.mismatchedRows, 7);
  assert.equal(run.missingRows, 1);
  assert.equal(run.extraRows, 1);
  assert.ok(run.aggregateFailures > 0);

  // evidence hash present + well-formed (manifest read-through)
  assert.match(run.evidenceHash, /^sha256:[0-9a-f]{64}$/);
  assert.match(run.rulesHash, /^sha256:[0-9a-f]{64}$/);

  // report-path persistence: link + artifact path recorded
  assert.equal(run.links.report, `/api/runs/${run.id}/report`);
  assert.ok(run.artifacts.reportHtmlPath);
  assert.ok(run.artifacts.evidenceJsonPath);
  assert.ok(run.artifacts.manifestPath);

  // findings persisted + retrievable
  const findings = (await json(`/api/runs/${run.id}/findings`)).body;
  assert.ok(Array.isArray(findings));
  assert.ok(findings.length > 0);
  for (const f of findings) {
    assert.ok(f.severity);
    assert.ok(f.type);
  }

  // report endpoint serves HTML
  const report = await fetch(`${base}/api/runs/${run.id}/report`);
  assert.equal(report.status, 200);
  assert.match(report.headers.get('content-type'), /text\/html/);
  const html = await report.text();
  assert.match(html, /<html/i);

  // evidence endpoint serves downloadable JSON whose hash matches the manifest
  const evidence = await fetch(`${base}/api/runs/${run.id}/evidence`);
  assert.equal(evidence.status, 200);
  assert.match(evidence.headers.get('content-disposition'), /attachment/);
  const evJson = await evidence.json();
  assert.ok(evJson.verdict, 'evidence JSON has a verdict');

  // run history lists it
  const history = (await json(`/api/projects/${project.id}/runs`)).body;
  assert.equal(history.length, 1);
  assert.equal(history[0].verdict, 'FAIL');
});

// ---- 10. API does not expose raw credentials/secrets ----
test('Snowflake credentials are never returned by any endpoint', async () => {
  const project = (await postJson('/api/projects', { name: 'Secret Project' })).body;

  const SECRET = 'sup3r-s3cret-pw-DO-NOT-LEAK';
  const created = await postJson(`/api/projects/${project.id}/table-pairs`, {
    name: 'live-pair',
    source: {
      type: 'snowflake',
      account: '',
      username: 'svc',
      password: SECRET,
      table: 'RAW.ORDERS',
    },
    target: { type: 'csv', path: 'packages/verification-engine/examples/target_broken.csv' },
    keyColumns: ['id'],
  });
  assert.equal(created.status, 201);

  // The creation response must not contain the secret, and must mark redaction.
  const createdText = JSON.stringify(created.body);
  assert.ok(!createdText.includes(SECRET), 'create response leaked the password');
  assert.equal(created.body.source.password, '***REDACTED***');
  assert.equal(created.body.source.hasCredentials, true);

  // Neither may the list endpoint.
  const listed = await json(`/api/projects/${project.id}/table-pairs`);
  assert.ok(!JSON.stringify(listed.body).includes(SECRET), 'list response leaked the password');

  // Snowflake is enabled: the run reaches the real driver, which rejects the
  // bogus (empty-account) config fast — the run is recorded as failed/ERROR and
  // still never echoes the secret.
  const enq = await postJson(`/api/table-pairs/${created.body.id}/runs`, {});
  assert.equal(enq.status, 202);
  assert.equal(enq.body.status, 'pending');
  await processNextRun(store);
  const run = (await json(`/api/runs/${enq.body.id}`)).body;
  assert.equal(run.status, 'failed');
  assert.equal(run.verdict, 'ERROR');
  assert.ok(run.errorMessage, 'failed run records why');
  assert.ok(!JSON.stringify(run).includes(SECRET), 'run response leaked the password');
});

// ---- path-traversal protection (Safe MAP_DATA_ROOT enforcement) ----
// A table-pair file path is attacker-influenced. A run whose descriptor points
// outside the data root must fail cleanly (no file read), not escape MAP_DATA_ROOT.
test('a run whose file path escapes MAP_DATA_ROOT fails cleanly without reading it', async () => {
  const project = (await postJson('/api/projects', { name: 'Traversal' })).body;
  const created = await postJson(`/api/projects/${project.id}/table-pairs`, {
    name: 'evil',
    source: { type: 'csv', path: '../../../../../../etc/passwd' },
    target: { type: 'csv', path: 'packages/verification-engine/examples/target_broken.csv' },
    keyColumns: ['id'],
  });
  assert.equal(created.status, 201);

  const enq = await postJson(`/api/table-pairs/${created.body.id}/runs`, {});
  assert.equal(enq.status, 202);
  await processNextRun(store);
  const run = (await json(`/api/runs/${enq.body.id}`)).body;
  assert.equal(run.status, 'failed');
  assert.equal(run.verdict, 'ERROR');
  assert.match(run.errorMessage, /data root|MAP_DATA_ROOT/i);
  // Absolute escape is rejected too.
  const abs = await postJson(`/api/projects/${project.id}/table-pairs`, {
    name: 'evil-abs',
    source: { type: 'csv', path: '/etc/passwd' },
    target: { type: 'csv', path: 'packages/verification-engine/examples/target_broken.csv' },
    keyColumns: ['id'],
  });
  const enq2 = await postJson(`/api/table-pairs/${abs.body.id}/runs`, {});
  await processNextRun(store);
  const run2 = (await json(`/api/runs/${enq2.body.id}`)).body;
  assert.equal(run2.status, 'failed');
  assert.match(run2.errorMessage, /data root|MAP_DATA_ROOT/i);
});

// ---- worker stale-run recovery ----
// A run claimed by a worker that then crashes is stranded in 'running'. The
// worker re-queues such orphans on a threshold so they execute again (the
// engine is deterministic, so a re-run is safe).
test('recoverStaleRuns re-queues orphaned running runs but spares fresh ones', async () => {
  const project = (await postJson('/api/projects', { name: 'Recovery' })).body;
  const tp = (await postJson(`/api/projects/${project.id}/table-pairs`, {
    name: 'pair',
    source: { type: 'csv', path: 'packages/verification-engine/examples/source.csv' },
    target: { type: 'csv', path: 'packages/verification-engine/examples/target_broken.csv' },
    keyColumns: ['id'],
    rules: { columnTypes: { id: 'NUMBER(10)', amount: 'NUMBER(12,2)' } },
  })).body;

  // Enqueue + claim (pending -> running), then "the worker dies" (we never run it).
  await postJson(`/api/table-pairs/${tp.id}/runs`, {});
  const claimed = await store.claimNextRun();
  assert.equal(claimed.status, 'running');

  // A generous threshold spares a run that was just claimed.
  assert.equal(await store.recoverStaleRuns(60_000), 0);
  assert.equal((await store.getRun(claimed.id)).status, 'running');

  // Past the threshold, the orphan is re-queued to 'pending'.
  await new Promise((r) => setTimeout(r, 5));
  const recovered = await store.recoverStaleRuns(1);
  assert.equal(recovered, 1);
  const requeued = await store.getRun(claimed.id);
  assert.equal(requeued.status, 'pending');
  assert.equal(requeued.started_at ?? null, null, 'started_at is cleared on re-queue');

  // And the re-queued run now executes to a verdict.
  await processNextRun(store);
  const done = await store.getRun(claimed.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.verdict, 'FAIL');
});

// ---- 1. async run worker + lifecycle ----
// Isolated server+store per test so queue assertions don't interfere with the
// shared one above.
async function freshApp() {
  const s = createStore(await openDb(':memory:'));
  const app = createServer(s);
  const srv = await new Promise((resolve) => { const x = app.listen(0, () => resolve(x)); });
  const b = `http://127.0.0.1:${srv.address().port}`;
  const post = (p, d) =>
    fetch(b + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d) })
      .then(async (r) => ({ status: r.status, body: await r.json() }));
  const get = (p) => fetch(b + p).then(async (r) => ({ status: r.status, body: await r.json() }));
  return { store: s, srv, post, get };
}

async function makePair(post, { source, target, keyColumns = ['id'], rules = {} }) {
  const project = (await post('/api/projects', { name: 'Q' })).body;
  const tp = (await post(`/api/projects/${project.id}/table-pairs`, { name: 'p', source, target, keyColumns, rules })).body;
  return { project, tp };
}

const GOOD_SRC = { type: 'csv', path: 'packages/verification-engine/examples/source.csv' };
const BROKEN_TGT = { type: 'csv', path: 'packages/verification-engine/examples/target_broken.csv' };

test('enqueue returns 202 pending; run stays pending until the worker runs', async () => {
  const { store: s, srv, post, get } = await freshApp();
  try {
    const { tp } = await makePair(post, { source: GOOD_SRC, target: BROKEN_TGT });

    const enq = await post(`/api/table-pairs/${tp.id}/runs`, {});
    assert.equal(enq.status, 202);
    assert.equal(enq.body.status, 'pending');
    assert.equal(enq.body.startedAt, null);
    assert.equal(await s.pendingRunCount(), 1);

    // Visible as pending over the API before any worker tick.
    const before = await get(`/api/runs/${enq.body.id}`);
    assert.equal(before.body.status, 'pending');

    const processed = await processNextRun(s);
    assert.equal(processed.id, enq.body.id);
    assert.equal(await s.pendingRunCount(), 0);

    const after = await get(`/api/runs/${enq.body.id}`);
    assert.equal(after.body.status, 'completed');
    assert.equal(after.body.verdict, 'FAIL');
  } finally { srv.close(); }
});

test('worker drains the queue FIFO and reports an empty queue', async () => {
  const { store: s, srv, post } = await freshApp();
  try {
    const { tp } = await makePair(post, { source: GOOD_SRC, target: BROKEN_TGT });
    const a = (await post(`/api/table-pairs/${tp.id}/runs`, {})).body;
    const b = (await post(`/api/table-pairs/${tp.id}/runs`, {})).body;
    assert.equal(await s.pendingRunCount(), 2);

    const first = await processNextRun(s);
    assert.equal(first.id, a.id, 'oldest pending claimed first');
    const second = await processNextRun(s);
    assert.equal(second.id, b.id);

    assert.equal(await processNextRun(s), null); // empty -> null, no throw
    assert.equal(await s.pendingRunCount(), 0);
  } finally { srv.close(); }
});

test('worker marks a run failed (verdict ERROR) when the engine cannot run', async () => {
  const { store: s, srv, post, get } = await freshApp();
  try {
    // A csv path that does not exist passes descriptor validation, but the
    // engine cannot read it -> failRun, never a silent pass.
    const { tp } = await makePair(post, {
      source: GOOD_SRC,
      target: { type: 'csv', path: 'packages/verification-engine/examples/does_not_exist.csv' },
    });
    const enq = await post(`/api/table-pairs/${tp.id}/runs`, {});
    assert.equal(enq.status, 202);

    const done = await processNextRun(s);
    assert.equal(done.status, 'failed');
    assert.equal(done.verdict, 'ERROR');

    const fetched = (await get(`/api/runs/${enq.body.id}`)).body;
    assert.equal(fetched.status, 'failed');
    assert.match(fetched.errorMessage, /not found/i);
  } finally { srv.close(); }
});

test('worker returns null when there is no pending work', async () => {
  const { store: s, srv } = await freshApp();
  try {
    assert.equal(await processNextRun(s), null);
  } finally { srv.close(); }
});

test('unknown engine override is rejected at enqueue (400)', async () => {
  const { srv, post } = await freshApp();
  try {
    const { tp } = await makePair(post, { source: GOOD_SRC, target: BROKEN_TGT });
    const bad = await post(`/api/table-pairs/${tp.id}/runs`, { engine: 'quantum' });
    assert.equal(bad.status, 400);
  } finally { srv.close(); }
});

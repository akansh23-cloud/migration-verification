// postgres.store.test.js
// 3b. Swappable production data layer: the metadata store runs on Postgres, not
// just SQLite. These tests drive the store over an in-process pglite (real
// Postgres in WASM) through the SAME makePgDriver builder the production `pg`
// driver uses — so the '$n' params, FOR UPDATE SKIP LOCKED claims, real
// transactions, and bigint→number casts are all exercised here without a
// server. The headline guarantee: the storage backend never changes a verdict,
// a count, or the evidence hash — an end-to-end FAIL on Postgres produces the
// byte-identical evidenceHash a FAIL on SQLite does.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/db.js';
import { createStore, publicRun, publicProject } from '../src/store.js';
import { executeRun } from '../src/runner.js';
import { createLocalEvidenceStore } from '../src/evidence-store.js';
import { createPgliteDriver } from './helpers/pglite-driver.js';

const SRC = 'packages/verification-engine/examples/source.csv';
const BROKEN = 'packages/verification-engine/examples/target_broken.csv';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// create (pending) -> claim -> execute against the local evidence store.
async function failRun(store, tp) {
  await store.createRun({ projectId: tp.project_id, tablePairId: tp.id });
  const claimed = await store.claimNextRun();
  return executeRun(store, claimed, tp, { evidenceStore: createLocalEvidenceStore() });
}

test('Postgres driver: project / table-pair / run / findings CRUD parity', async () => {
  const store = createStore(await createPgliteDriver());

  // project create -> get -> list
  const project = await store.createProject({ name: 'PG CRUD', description: 'd' });
  assert.ok(project.id.startsWith('proj_'));
  assert.equal(project.workspace_id, store.workspaceId);
  assert.equal((await store.getProject(project.id)).name, 'PG CRUD');
  assert.equal((await store.listProjects()).length, 1);

  // table-pair create -> get -> list
  const tp = await store.createTablePair(project.id, {
    name: 'orders', source: { type: 'csv', path: SRC }, target: { type: 'csv', path: BROKEN },
    keyColumns: ['id'], rules: {},
  });
  assert.ok(tp.id.startsWith('tp_'));
  assert.equal((await store.getTablePair(tp.id)).name, 'orders');
  assert.equal((await store.listTablePairs(project.id)).length, 1);

  // run create -> claim (pending->running) -> execute -> findings persisted
  const run = await failRun(store, tp);
  assert.equal(run.status, 'completed');
  assert.equal(run.verdict, 'FAIL');
  const findings = await store.listFindings(run.id);
  assert.ok(findings.length > 0);
  // findings come back in deterministic insertion order (ordinal ASC)
  const ordinals = findings.map((f) => f.ordinal);
  assert.deepEqual(ordinals, [...ordinals].sort((a, b) => a - b));
  assert.deepEqual(ordinals, ordinals.map((_, i) => i));

  // listRuns / getRun scoped reads
  assert.equal((await store.listRuns(project.id)).length, 1);
  assert.equal((await store.getRun(run.id)).id, run.id);

  await store.driver.close();
});

test('Postgres driver: aggregate counts arrive as JS numbers (not bigint/string)', async () => {
  const store = createStore(await createPgliteDriver());
  const project = await store.createProject({ name: 'counts' });
  const tp = await store.createTablePair(project.id, {
    name: 'p', source: { type: 'csv', path: SRC }, target: { type: 'csv', path: BROKEN }, keyColumns: ['id'], rules: {},
  });
  await failRun(store, tp);

  const stats = publicProject(await store.getProject(project.id)).stats;
  for (const k of ['tablePairCount', 'runCount', 'passCount', 'failCount']) {
    assert.equal(typeof stats[k], 'number', `${k} must be a JS number`);
  }
  assert.equal(stats.tablePairCount, 1);
  assert.equal(stats.runCount, 1);
  assert.equal(stats.failCount, 1);
  assert.equal(typeof (await store.pendingRunCount()), 'number');
  await store.driver.close();
});

test('Postgres driver: claimNextRun drains FIFO via FOR UPDATE SKIP LOCKED', async () => {
  const store = createStore(await createPgliteDriver());
  const project = await store.createProject({ name: 'queue' });
  const tp = await store.createTablePair(project.id, {
    name: 'p', source: { type: 'csv', path: SRC }, target: { type: 'csv', path: BROKEN }, keyColumns: ['id'], rules: {},
  });

  // Enqueue three; the 2ms gap guarantees distinct created_at so FIFO order is
  // unambiguous (ids are random UUIDs, the secondary sort key).
  const ids = [];
  for (let i = 0; i < 3; i++) {
    ids.push((await store.createRun({ projectId: project.id, tablePairId: tp.id })).id);
    await sleep(2);
  }
  assert.equal(await store.pendingRunCount(), 3);

  const c1 = await store.claimNextRun();
  const c2 = await store.claimNextRun();
  const c3 = await store.claimNextRun();
  assert.deepEqual([c1.id, c2.id, c3.id], ids, 'claims come out oldest-first');
  assert.equal(c1.status, 'running');
  assert.equal(await store.claimNextRun(), null); // empty queue -> null
  assert.equal(await store.pendingRunCount(), 0);
  await store.driver.close();
});

test('cross-backend determinism: a FAIL run on Postgres has the SAME evidenceHash as on SQLite', async () => {
  // SQLite baseline
  const sqlite = createStore(await openDb(':memory:'));
  const sp = await sqlite.createProject({ name: 'sqlite' });
  const stp = await sqlite.createTablePair(sp.id, {
    name: 'p', source: { type: 'csv', path: SRC }, target: { type: 'csv', path: BROKEN }, keyColumns: ['id'], rules: {},
  });
  const sqliteRun = await failRun(sqlite, stp);
  const sqliteHash = publicRun(sqliteRun).evidenceHash;
  assert.match(sqliteHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(sqliteRun.verdict, 'FAIL');

  // Postgres (pglite) — identical inputs
  const pg = createStore(await createPgliteDriver());
  const pp = await pg.createProject({ name: 'pg' });
  const ptp = await pg.createTablePair(pp.id, {
    name: 'p', source: { type: 'csv', path: SRC }, target: { type: 'csv', path: BROKEN }, keyColumns: ['id'], rules: {},
  });
  const pgRun = await failRun(pg, ptp);
  const pgHash = publicRun(pgRun).evidenceHash;

  assert.equal(pgRun.verdict, 'FAIL');
  assert.equal(pgHash, sqliteHash, 'the metadata backend must never change the evidence hash');

  // counts match too (the engine is the single source of truth on both)
  const a = publicRun(sqliteRun);
  const b = publicRun(pgRun);
  for (const k of ['sourceRowCount', 'targetRowCount', 'matchedRows', 'mismatchedRows', 'missingRows', 'extraRows']) {
    assert.equal(b[k], a[k], `${k} parity`);
  }

  await sqlite.driver.close();
  await pg.driver.close();
});

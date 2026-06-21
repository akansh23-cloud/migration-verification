// connections.test.js
// 2. Secure connection store + live Databricks.
// Covers: envelope encryption round-trip + tamper rejection; the profile store
// keeps secrets encrypted and never returns them; and a LIVE Databricks run
// executed end-to-end against a disposable SQLite "warehouse" (a fake driver
// injected at the connector seam) yields the correct verdict and a reproducible
// evidence hash. Snowflake is enabled (wired to the real connector).
//
// The metadata store is async (swappable SQLite/Postgres driver), so every
// store call is awaited; the connector warehouse fake stays synchronous.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

// Fixed 32-byte master key so the envelope is deterministic across the run.
process.env.MAP_MASTER_KEY ||= Buffer.alloc(32, 7).toString('base64');

import { openDb } from '../src/db.js';
import { createStore, publicRun, publicConnectionProfile } from '../src/store.js';
import { createServer } from '../src/server.js';
import { executeRun } from '../src/runner.js';
import { hasConnector, buildConnector } from '../src/connectors.js';
import { encryptSecret, decryptSecret, _resetKeyCache } from '../src/crypto.js';

_resetKeyCache();

const COLS = ['id', 'source_system', 'amount'];
const TYPES = { id: 'NUMBER(10)', source_system: 'VARCHAR(20)', amount: 'NUMBER(12,2)' };

// A disposable SQLite warehouse + a connector factory over it. The factory is
// injected into the runner, so the live path (profile decrypt -> sqlSource ->
// streaming merge-join -> evidence) runs end-to-end with no live driver.
function makeWarehouse() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE src (id INTEGER, source_system TEXT, amount TEXT);');
  db.exec('CREATE TABLE tgt (id INTEGER, source_system TEXT, amount TEXT);');
  const insS = db.prepare('INSERT INTO src VALUES (?,?,?)');
  const insT = db.prepare('INSERT INTO tgt VALUES (?,?,?)');
  // source: 1..4
  for (const r of [[1, 'a', '10.00'], [2, 'b', '20.00'], [3, 'c', '30.00'], [4, 'd', '40.00']]) insS.run(...r);
  // target: id2 amount changed (mismatch), id4 missing, id5 extra
  for (const r of [[1, 'a', '10.00'], [2, 'b', '25.00'], [3, 'c', '30.00'], [5, 'e', '50.00']]) insT.run(...r);

  const connectors = [];
  const calls = [];
  const factory = async (type, config) => {
    const c = {
      type, config, lastSql: null, closed: false,
      async *query(sql) { this.lastSql = sql; calls.push(sql); for (const row of db.prepare(sql).all()) yield row; },
      async close() { this.closed = true; },
    };
    connectors.push(c);
    return c;
  };
  factory.connectors = connectors;
  factory.calls = calls;
  return factory;
}

// Mirror the worker: create (pending) -> claim -> execute with the factory.
async function runLive(store, tablePair, factory) {
  await store.createRun({ projectId: tablePair.project_id, tablePairId: tablePair.id });
  const claimed = await store.claimNextRun();
  return executeRun(store, claimed, tablePair, { connectorFactory: factory });
}

test('envelope encryption round-trips and rejects tampering', () => {
  const v = { token: 'dapiSECRET', nested: { k: 1 } };
  const env = encryptSecret(v);
  assert.doesNotMatch(env, /dapiSECRET/); // ciphertext, not plaintext
  assert.deepEqual(decryptSecret(env), v); // round-trip
  assert.equal(JSON.parse(env).v, 'v1'); // versioned envelope
  const bad = JSON.parse(env);
  bad.data.ct = Buffer.from('tampered').toString('base64');
  assert.throws(() => decryptSecret(JSON.stringify(bad))); // GCM auth failure
});

test('connection profile stores secrets encrypted and never returns them', async () => {
  const store = createStore(await openDb(':memory:'));
  const app = createServer(store);
  const srv = await new Promise((r) => { const x = app.listen(0, () => r(x)); });
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const SECRET = 'dapiTOPSECRETtoken';
    const res = await fetch(base + '/api/connection-profiles', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'dbx', type: 'databricks', config: { host: 'adb.example.net', http_path: '/sql/1.0/wh/x', token: SECRET } }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.ok(!JSON.stringify(body).includes(SECRET), 'token leaked in create response');
    assert.equal(body.config.token, '***REDACTED***');
    assert.equal(body.config.host, 'adb.example.net'); // public field preserved
    assert.equal(body.hasCredentials, true);

    const list = await (await fetch(base + '/api/connection-profiles')).json();
    assert.ok(!JSON.stringify(list).includes(SECRET), 'token leaked in list');

    // Server-side: the row carries no plaintext token, but resolve decrypts it.
    const row = await store.getConnectionProfile(body.id);
    assert.ok(!JSON.stringify(row).includes(SECRET), 'token stored in clear');
    assert.equal((await store.resolveConnectionConfig(body.id)).token, SECRET);

    // Unknown type rejected.
    const bad = await fetch(base + '/api/connection-profiles', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'x', type: 'mysql', config: {} }),
    });
    assert.equal(bad.status, 400);
  } finally { srv.close(); }
});

test('live Databricks run via encrypted profile yields the correct verdict + reproducible hash', async () => {
  const store = createStore(await openDb(':memory:'));
  const TOKEN = 'dapiLIVEtoken999';
  const profile = await store.createConnectionProfile({
    name: 'dbx', type: 'databricks',
    config: { host: 'adb.example.net', http_path: '/sql/1.0/wh/x', token: TOKEN },
  });
  // Token is redacted in the public view but decryptable server-side.
  assert.equal(publicConnectionProfile(await store.getConnectionProfile(profile.id)).config.token, '***REDACTED***');
  assert.equal((await store.resolveConnectionConfig(profile.id)).token, TOKEN);

  const project = await store.createProject({ name: 'live' });
  const liveDesc = { type: 'databricks', connectionProfileId: profile.id, columns: COLS };
  const tp = await store.createTablePair(project.id, {
    name: 'orders',
    source: { ...liveDesc, table: 'src' },
    target: { ...liveDesc, table: 'tgt' },
    keyColumns: ['id'],
    rules: { columnTypes: TYPES },
  });
  // The stored table pair never contains the token (it lives only in the profile).
  assert.ok(!JSON.stringify(await store.getTablePair(tp.id)).includes(TOKEN));

  // Run 1
  const wh1 = makeWarehouse();
  const r1 = await runLive(store, tp, wh1);
  assert.equal(r1.status, 'completed');
  assert.equal(r1.verdict, 'FAIL');
  const p1 = publicRun(r1);
  assert.equal(p1.sourceRowCount, 4);
  assert.equal(p1.targetRowCount, 4);
  assert.equal(p1.matchedRows, 2);   // id 1,3
  assert.equal(p1.mismatchedRows, 1); // id2 amount differs
  assert.equal(p1.missingRows, 1);   // id4 missing in target
  assert.equal(p1.extraRows, 1);     // id5 extra in target
  assert.match(p1.evidenceHash, /^sha256:[0-9a-f]{64}$/);
  // sqlSource pushed a sorted SELECT down to the warehouse, and connectors closed.
  assert.ok(wh1.calls.some((s) => /ORDER BY/i.test(s)), 'ORDER BY pushed down');
  assert.ok(wh1.connectors.length === 2 && wh1.connectors.every((c) => c.closed), 'both connectors closed');

  // Run 2 — identical data through a fresh warehouse -> identical evidence hash.
  const wh2 = makeWarehouse();
  const r2 = await runLive(store, tp, wh2);
  const p2 = publicRun(r2);
  assert.equal(p2.verdict, 'FAIL');
  assert.equal(p1.evidenceHash, p2.evidenceHash, 'identical inputs must yield an identical evidenceHash');
});

test('live Databricks PASS when source and target match', async () => {
  const store = createStore(await openDb(':memory:'));
  const profile = await store.createConnectionProfile({ name: 'dbx', type: 'databricks', config: { host: 'h', http_path: '/p', token: 't' } });
  const project = await store.createProject({ name: 'clean' });
  const tp = await store.createTablePair(project.id, {
    name: 'clean',
    source: { type: 'databricks', connectionProfileId: profile.id, table: 'src', columns: COLS },
    target: { type: 'databricks', connectionProfileId: profile.id, table: 'src', columns: COLS }, // same table both sides
    keyColumns: ['id'],
    rules: { columnTypes: TYPES },
  });
  const r = await runLive(store, tp, makeWarehouse());
  assert.equal(r.status, 'completed');
  assert.equal(r.verdict, 'PASS');
  assert.equal(publicRun(r).matchedRows, 4);
});

test('Snowflake is enabled: the registry wires the real connector (not a stub)', async () => {
  assert.equal(hasConnector('snowflake'), true);
  // Building it reaches the real driver (snowflake-sdk) and fails on the bogus
  // config — it must NOT throw the old LIVE_NOT_ENABLED stub. An empty account
  // fails fast at the driver's own validation, so there is no network call.
  await assert.rejects(
    () => buildConnector('snowflake', { account: '', username: '', password: '' }),
    (err) => {
      assert.notEqual(err.code, 'LIVE_NOT_ENABLED', 'snowflake must no longer be stubbed');
      assert.doesNotMatch(String(err.message || ''), /not enabled/i);
      return true;
    }
  );
});

test('live Snowflake run reaches the real driver and fails cleanly on bad config', async () => {
  const store = createStore(await openDb(':memory:'));
  // Empty account => the Snowflake driver rejects synchronously at validation
  // (no network), so the run fails fast — proving the live path is wired.
  const profile = await store.createConnectionProfile({ name: 'sf', type: 'snowflake', config: { account: '', username: '', password: '' } });
  const project = await store.createProject({ name: 'sf' });
  const tp = await store.createTablePair(project.id, {
    name: 't',
    source: { type: 'snowflake', connectionProfileId: profile.id, table: 'RAW.ORDERS', columns: ['id'] },
    target: { type: 'csv', path: 'packages/verification-engine/examples/target_broken.csv' },
    keyColumns: ['id'], rules: {},
  });
  await store.createRun({ projectId: project.id, tablePairId: tp.id });
  const claimed = await store.claimNextRun();
  const r = await executeRun(store, claimed, tp);
  assert.equal(r.status, 'failed');
  assert.equal(r.verdict, 'ERROR');
  // It reached the real driver (a config/connection error), NOT the old stub.
  assert.doesNotMatch(r.error_message, /not enabled/i);
});

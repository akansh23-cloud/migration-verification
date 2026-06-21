// clientsort.test.js
// The collation-safety escape hatch for legacy live sources.
//
// The streaming merge-join needs both sides to arrive in the engine's canonical
// key order. Some legacy engines (Db2 z/OS EBCDIC, SQL Server CI/AI collations,
// Sybase/Teradata sort orders) cannot be trusted to emit that order via
// ORDER BY. The engine is fail-loud about this: if a stream arrives out of
// order it records `outOfOrder` and returns FAIL — it never silently certifies
// a wrong answer. Setting `clientSort:true` makes the runner pull that side
// WITHOUT an ORDER BY and materialise it, then run the order-independent
// in-memory engine, which keys both sides canonically. The verdict and counts
// are correct and the evidence hash is reproducible.
//
// These tests inject a "hostile" warehouse that IGNORES ORDER BY (returns rows
// in physical/insertion order) to stand in for an untrusted collation, and show:
//   1. clientSort turns a hostile engine into a correct PASS, pushing no ORDER BY
//   2. without clientSort the SAME hostile engine fails LOUD (not a false PASS)
//   3. clientSort verdict + evidence hash are reproducible run-to-run

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

process.env.MAP_MASTER_KEY ||= Buffer.alloc(32, 7).toString('base64');

import { openDb } from '../src/db.js';
import { createStore, publicRun } from '../src/store.js';
import { executeRun } from '../src/runner.js';
import { _resetKeyCache } from '../src/crypto.js';

_resetKeyCache();

const COLS = ['id', 'source_system', 'amount'];
const TYPES = { id: 'NUMBER(10)', source_system: 'VARCHAR(20)', amount: 'NUMBER(12,2)' };

// A warehouse that returns rows in PHYSICAL (insertion) order regardless of any
// ORDER BY in the SQL — i.e. an engine whose collation does not match the
// harness key order. Rows are inserted shuffled so a non-canonical stream is
// guaranteed. `honorOrderBy:true` flips it back to a well-behaved engine.
function makeHostileWarehouse({ srcRows, tgtRows, honorOrderBy = false }) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE src (id INTEGER, source_system TEXT, amount TEXT);');
  db.exec('CREATE TABLE tgt (id INTEGER, source_system TEXT, amount TEXT);');
  const insS = db.prepare('INSERT INTO src VALUES (?,?,?)');
  const insT = db.prepare('INSERT INTO tgt VALUES (?,?,?)');
  for (const r of srcRows) insS.run(...r);
  for (const r of tgtRows) insT.run(...r);

  const calls = [];
  const connectors = [];
  const factory = async (type, config) => {
    const c = {
      type, config, closed: false,
      async *query(sql) {
        calls.push(sql);
        const effective = honorOrderBy ? sql : sql.replace(/ORDER BY[\s\S]*$/i, '');
        for (const row of db.prepare(effective).all()) yield row;
      },
      async close() { this.closed = true; },
    };
    connectors.push(c);
    return c;
  };
  factory.calls = calls;
  factory.connectors = connectors;
  return factory;
}

// Mirror the worker: create (pending) -> claim -> execute with the factory.
async function runLive(store, tablePair, factory) {
  await store.createRun({ projectId: tablePair.project_id, tablePairId: tablePair.id });
  const claimed = await store.claimNextRun();
  return executeRun(store, claimed, tablePair, { connectorFactory: factory });
}

async function makePair(store, { clientSort }) {
  const profile = await store.createConnectionProfile({
    name: 'legacy', type: 'databricks',
    config: { host: 'h', http_path: '/p', token: 't' },
  });
  const project = await store.createProject({ name: 'cs' });
  const desc = { type: 'databricks', connectionProfileId: profile.id, columns: COLS };
  const rules = { columnTypes: TYPES, ...(clientSort ? { clientSort: true } : {}) };
  return store.createTablePair(project.id, {
    name: 'orders',
    source: { ...desc, table: 'src' },
    target: { ...desc, table: 'tgt' },
    keyColumns: ['id'],
    rules,
  });
}

// Identical data on both sides -> the correct verdict is PASS. Inserted shuffled.
const IDENTICAL = [[3, 'c', '30.00'], [1, 'a', '10.00'], [4, 'd', '40.00'], [2, 'b', '20.00']];

test('clientSort: a collation-hostile engine reconciles correctly (PASS), no ORDER BY pushed', async () => {
  const store = createStore(await openDb(':memory:'));
  const tp = await makePair(store, { clientSort: true });
  const wh = makeHostileWarehouse({ srcRows: IDENTICAL, tgtRows: IDENTICAL, honorOrderBy: false });

  const r = await runLive(store, tp, wh);
  assert.equal(r.status, 'completed');
  assert.equal(r.verdict, 'PASS', 'identical data must PASS even though the engine ignores ORDER BY');
  assert.equal(publicRun(r).matchedRows, 4);
  // The whole point: clientSort must NOT rely on the engine's ORDER BY.
  assert.ok(!wh.calls.some((s) => /ORDER BY/i.test(s)), 'clientSort must push no ORDER BY');
  assert.ok(wh.connectors.length === 2 && wh.connectors.every((c) => c.closed), 'connectors closed');
});

test('without clientSort the SAME hostile engine fails LOUD (never a false PASS)', async () => {
  const store = createStore(await openDb(':memory:'));
  const tp = await makePair(store, { clientSort: false });
  const wh = makeHostileWarehouse({ srcRows: IDENTICAL, tgtRows: IDENTICAL, honorOrderBy: false });

  const r = await runLive(store, tp, wh);
  assert.equal(r.status, 'completed');
  // Data is identical, so a trustworthy engine would PASS; because this engine
  // ignores ORDER BY, the stream is out of order and the engine refuses to
  // certify it — FAIL, not a bogus PASS.
  assert.equal(r.verdict, 'FAIL', 'out-of-order stream must FAIL, not silently PASS');
  // Contrast: the normal path DID push ORDER BY (which the hostile engine ignored).
  assert.ok(wh.calls.some((s) => /ORDER BY/i.test(s)), 'normal path pushes ORDER BY down');
});

test('clientSort verdict + evidence hash are reproducible', async () => {
  // Mismatch dataset: id2 amount differs, id4 missing in target, id5 extra.
  const src = [[3, 'c', '30.00'], [1, 'a', '10.00'], [4, 'd', '40.00'], [2, 'b', '20.00']];
  const tgt = [[5, 'e', '50.00'], [2, 'b', '25.00'], [1, 'a', '10.00'], [3, 'c', '30.00']];

  const store = createStore(await openDb(':memory:'));
  const tp = await makePair(store, { clientSort: true });

  const r1 = publicRun(await runLive(store, tp, makeHostileWarehouse({ srcRows: src, tgtRows: tgt })));
  assert.equal(r1.verdict, 'FAIL');
  assert.equal(r1.matchedRows, 2);    // id 1,3
  assert.equal(r1.mismatchedRows, 1); // id2 amount differs
  assert.equal(r1.missingRows, 1);    // id4 missing in target
  assert.equal(r1.extraRows, 1);      // id5 extra in target
  assert.match(r1.evidenceHash, /^sha256:[0-9a-f]{64}$/);

  const r2 = publicRun(await runLive(store, tp, makeHostileWarehouse({ srcRows: src, tgtRows: tgt })));
  assert.equal(r1.evidenceHash, r2.evidenceHash, 'identical inputs must yield an identical evidenceHash');
});

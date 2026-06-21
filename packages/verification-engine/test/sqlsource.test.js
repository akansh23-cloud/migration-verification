// sqlsource.test.js — the SQL connector seam.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sqlSource, arrayConnector } from '../src/sqlsource.js';
import { mergeJoinReconcile } from '../src/mergejoin.js';
import { sortByKey } from '../src/keyorder.js';

const TYPES = { id: 'NUMBER(10)', name: 'VARCHAR(20)' };
const COLS = ['id', 'name'];
const KEY = ['id'];

test('builds a sorted, projected SELECT', () => {
  const s = sqlSource(arrayConnector([]), { table: 'CORE.ACCOUNTS', columns: COLS, key: KEY });
  const sql = s.sql();
  assert.match(sql, /SELECT id, name FROM CORE\.ACCOUNTS/);
  assert.match(sql, /ORDER BY id/);
  assert.equal(s.columns().join(','), 'id,name');
});

test('pushes a WHERE and a sample predicate into the query', () => {
  const s = sqlSource(arrayConnector([]), {
    table: 'T', columns: COLS, key: KEY,
    where: 'region = 1', sampleExpr: 'MOD(ABS(HASH(id)), 1000000) < 5000',
  });
  const sql = s.sql();
  assert.match(sql, /WHERE \(region = 1\) AND \(MOD\(ABS\(HASH\(id\)\), 1000000\) < 5000\)/);
});

test('rows() streams the connector results asynchronously', async () => {
  const data = [{ id: 1, name: 'a' }, { id: 2, name: 'b' }];
  const conn = arrayConnector(data);
  const s = sqlSource(conn, { table: 'T', columns: COLS, key: KEY });
  const seen = [];
  for await (const r of s.rows()) seen.push(r);
  assert.deepEqual(seen, data);
  assert.match(conn.lastSql, /ORDER BY id/);
});

test('two SQL sources reconcile end-to-end through the streaming engine', async () => {
  const data = sortByKey(
    [{ id: 3, name: 'c' }, { id: 1, name: 'a' }, { id: 2, name: 'b' }],
    KEY, TYPES,
  );
  const source = sqlSource(arrayConnector(data), { table: 'SRC', columns: COLS, key: KEY, name: 'src' });
  const target = sqlSource(arrayConnector(data.map((x) => ({ ...x }))), { table: 'TGT', columns: COLS, key: KEY, name: 'tgt' });
  const r = await mergeJoinReconcile(source, target, { key: KEY, colTypes: TYPES });
  assert.equal(r.verdict, 'PASS');
  assert.equal(r.keyedDiff.matched, 3);
});

test('self-test pattern: a table reconciled against itself via independent cursors PASSes', async () => {
  // Mirrors `--self-test`: two independent connectors over the SAME rows (as a
  // live table reconciled against itself would produce) must come back PASS.
  const data = sortByKey(
    [{ id: 2, name: 'b' }, { id: 1, name: 'a' }, { id: 3, name: 'c' }],
    KEY, TYPES,
  );
  const srcConn = arrayConnector(data);
  const tgtConn = arrayConnector(data.map((x) => ({ ...x }))); // independent cursor
  const source = sqlSource(srcConn, { table: 'T', columns: COLS, key: KEY, name: 'self:T' });
  const target = sqlSource(tgtConn, { table: 'T', columns: COLS, key: KEY, name: 'self:T' });
  const r = await mergeJoinReconcile(source, target, { key: KEY, colTypes: TYPES, rowCount: data.length });
  assert.equal(r.verdict, 'PASS');
  assert.equal(r.keyedDiff.matched, data.length);
  assert.equal(r.keyedDiff.mismatched, 0);
});

test('connector without query() is rejected', () => {
  assert.throws(() => sqlSource({}, { table: 'T', columns: COLS, key: KEY }), /connector/);
});

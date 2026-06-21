// schema.test.js — schema-drift detection (a first-class finding type).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffSchema, normalizeType } from '../src/schema.js';
import { reconcile } from '../src/reconcile.js';
import { arraySource } from '../src/rowsource.js';
import { deriveFindings } from '../src/findings.js';

test('no drift when schemas match exactly', () => {
  const r = diffSchema(['id', 'name'], ['id', 'name'], { srcTypes: { id: 'INT', name: 'VARCHAR(20)' }, tgtTypes: { id: 'INT', name: 'VARCHAR(20)' } });
  assert.ok(r.ok);
  assert.equal(r.drift.length, 0);
  assert.deepEqual(r.counts, { added: 0, dropped: 0, retyped: 0 });
});

test('dropped column is high severity', () => {
  const r = diffSchema(['id', 'name', 'ssn'], ['id', 'name'], {});
  assert.equal(r.counts.dropped, 1);
  const d = r.drift.find((x) => x.kind === 'COLUMN_DROPPED');
  assert.equal(d.column, 'ssn');
  assert.equal(d.severity, 'high');
});

test('added column is low severity', () => {
  const r = diffSchema(['id'], ['id', 'created_at'], {});
  assert.equal(r.counts.added, 1);
  const a = r.drift.find((x) => x.kind === 'COLUMN_ADDED');
  assert.equal(a.column, 'created_at');
  assert.equal(a.severity, 'low');
});

test('retype is detected only with both side types and is medium severity', () => {
  // without source types: no retype claim (type unknown on a side)
  const noClaim = diffSchema(['id', 'amt'], ['id', 'amt'], { tgtTypes: { id: 'INT', amt: 'VARCHAR(20)' } });
  assert.equal(noClaim.counts.retyped, 0);

  // with both: NUMBER(12,2) -> VARCHAR is a retype
  const r = diffSchema(['id', 'amt'], ['id', 'amt'], {
    srcTypes: { id: 'INT', amt: 'NUMBER(12,2)' },
    tgtTypes: { id: 'INT', amt: 'VARCHAR(20)' },
  });
  assert.equal(r.counts.retyped, 1);
  const d = r.drift.find((x) => x.kind === 'COLUMN_RETYPED');
  assert.equal(d.column, 'amt');
  assert.equal(d.severity, 'medium');
  assert.equal(d.sourceType, 'NUMBER(12,2)');
  assert.equal(d.targetType, 'VARCHAR(20)');
});

test('type normalisation collapses synonyms/case/whitespace but keeps width', () => {
  assert.equal(normalizeType('INTEGER'), normalizeType('int'));
  assert.equal(normalizeType('  Varchar2 (20) '), 'varchar(20)');
  assert.equal(normalizeType('NUMERIC(10,2)'), normalizeType('decimal(10,2)'));
  // width/precision is preserved => still drift
  assert.notEqual(normalizeType('NUMBER(12,2)'), normalizeType('NUMBER(10,0)'));
  // a synonym pair is NOT drift
  const r = diffSchema(['x'], ['x'], { srcTypes: { x: 'INTEGER' }, tgtTypes: { x: 'INT' } });
  assert.equal(r.counts.retyped, 0);
});

test('excluded columns are not reported as drift', () => {
  const r = diffSchema(['id', 'tmp'], ['id'], { excludeColumns: ['tmp'] });
  assert.equal(r.counts.dropped, 0);
  assert.ok(r.ok);
});

test('drift is emitted in a stable (sorted) order — reproducible', () => {
  const a = diffSchema(['id', 'z', 'a', 'm'], ['id'], {});
  const b = diffSchema(['id', 'z', 'a', 'm'], ['id'], {});
  assert.deepEqual(a.drift.map((d) => d.column), b.drift.map((d) => d.column));
  // dropped columns sorted: a, m, z
  assert.deepEqual(a.drift.filter((d) => d.kind === 'COLUMN_DROPPED').map((d) => d.column), ['a', 'm', 'z']);
});

const COLS = ['id', 'name'];
const TYPES = { id: 'NUMBER(10)', name: 'VARCHAR(20)' };

test('engine: a dropped column raises the verdict and appears as a finding', () => {
  const src = [{ id: '1', name: 'a', ssn: 'x' }, { id: '2', name: 'b', ssn: 'y' }];
  const tgt = [{ id: '1', name: 'a' }, { id: '2', name: 'b' }];
  const r = reconcile(
    arraySource(src, ['id', 'name', 'ssn'], 'src'),
    arraySource(tgt, COLS, 'tgt'),
    { key: ['id'], colTypes: TYPES },
  );
  assert.ok(r.schema, 'schema block present');
  assert.equal(r.schema.counts.dropped, 1);
  assert.equal(r.verdict, 'FAIL'); // dropped column => data loss => FAIL
  const findings = deriveFindings(r);
  assert.ok(findings.some((f) => f.type === 'SCHEMA_DRIFT_COLUMN_DROPPED' && f.column === 'ssn'));
});

test('engine: a retype (source types supplied) raises the verdict', () => {
  const data = [{ id: '1', amt: '10.00' }, { id: '2', amt: '20.00' }];
  const r = reconcile(
    arraySource(data, ['id', 'amt'], 'src'),
    arraySource(data.map((x) => ({ ...x })), ['id', 'amt'], 'tgt'),
    { key: ['id'], colTypes: { id: 'NUMBER(10)', amt: 'VARCHAR(20)' }, sourceColTypes: { id: 'NUMBER(10)', amt: 'NUMBER(12,2)' } },
  );
  assert.equal(r.schema.counts.retyped, 1);
  assert.equal(r.verdict, 'FAIL');
});

test('engine: schemaDrift:false disables the block and its verdict effect', () => {
  const src = [{ id: '1', name: 'a', extra: 'x' }];
  const tgt = [{ id: '1', name: 'a' }];
  const r = reconcile(
    arraySource(src, ['id', 'name', 'extra'], 'src'),
    arraySource(tgt, COLS, 'tgt'),
    { key: ['id'], colTypes: TYPES, schemaDrift: false },
  );
  assert.equal(r.schema, null);
  assert.equal(r.verdict, 'PASS'); // dropped column not escalated when disabled
});

test('engine: an added target column is a WARN, not a FAIL', () => {
  const src = [{ id: '1', name: 'a' }, { id: '2', name: 'b' }];
  const tgt = [{ id: '1', name: 'a', created_at: '2024' }, { id: '2', name: 'b', created_at: '2024' }];
  const r = reconcile(
    arraySource(src, COLS, 'src'),
    arraySource(tgt, ['id', 'name', 'created_at'], 'tgt'),
    { key: ['id'], colTypes: TYPES },
  );
  assert.equal(r.schema.counts.added, 1);
  assert.equal(r.verdict, 'WARN');
});

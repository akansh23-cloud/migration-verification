import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rowKey, rowHash, contentHash, fnv1a64, fnv1a64Hex } from '../src/rowhash.js';
import { Buffer } from 'node:buffer';

const types = { id: 'NUMBER(10)', a: 'VARCHAR(40)', b: 'VARCHAR(40)', amt: 'FLOAT' };

test('field-boundary safety: ("ab","c") != ("a","bc")', () => {
  const h1 = rowHash({ a: 'ab', b: 'c' }, ['a', 'b'], types).hash;
  const h2 = rowHash({ a: 'a', b: 'bc' }, ['a', 'b'], types).hash;
  assert.notEqual(h1, h2);
});

test('row hash excludes approximate-numeric columns', () => {
  const r1 = rowHash({ id: '1', a: 'x', amt: '1.0000001' }, ['id', 'a', 'amt'], types);
  const r2 = rowHash({ id: '1', a: 'x', amt: '9.9999999' }, ['id', 'a', 'amt'], types);
  // amt differs wildly but is not hashed; the exact columns match
  assert.equal(r1.hash, r2.hash);
  assert.deepEqual(r1.hashedColumns, ['id', 'a']);
  assert.deepEqual(r1.toleranceColumns, ['amt']);
});

test('row hash is stable across equivalent numeric spellings', () => {
  const r1 = rowHash({ id: '1', a: 'x' }, ['id', 'a'], types).hash;
  const r2 = rowHash({ id: '01', a: 'x' }, ['id', 'a'], types).hash;
  assert.equal(r1, r2);
});

test('row key: composite keys cannot collide', () => {
  const k1 = rowKey({ a: 'ab', b: 'c' }, ['a', 'b'], types);
  const k2 = rowKey({ a: 'a', b: 'bc' }, ['a', 'b'], types);
  assert.notEqual(k1, k2);
});

test('row key: numeric and string key align', () => {
  const k1 = rowKey({ id: 1 }, ['id'], types);
  const k2 = rowKey({ id: '1' }, ['id'], types);
  assert.equal(k1, k2);
});

test('fnv1a64 is deterministic and endian-free', () => {
  const h = fnv1a64(Buffer.from('hello'));
  assert.equal(typeof h, 'bigint');
  assert.equal(fnv1a64Hex('hello'), fnv1a64Hex('hello'));
  assert.notEqual(fnv1a64Hex('hello'), fnv1a64Hex('hellp'));
});

test('contentHash reports length (truncation signal)', () => {
  const full = contentHash('x'.repeat(1000));
  const trunc = contentHash('x'.repeat(900));
  assert.notEqual(full.hash, trunc.hash);
  assert.equal(full.length, 1000);
  assert.equal(trunc.length, 900);
});

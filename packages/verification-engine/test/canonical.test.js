import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalDecimal, canonicalTimestamp, canonicalField,
  isApproxType, isLobType, TAG,
} from '../src/canonical.js';

test('decimal: trailing zeros and leading zeros normalise', () => {
  assert.equal(canonicalDecimal('1.50'), '1.5');
  assert.equal(canonicalDecimal('001.2300'), '1.23');
  assert.equal(canonicalDecimal('100.00'), '100');
  assert.equal(canonicalDecimal('0.500'), '0.5');
  assert.equal(canonicalDecimal('+42'), '42');
});

test('decimal: minus zero collapses to zero', () => {
  assert.equal(canonicalDecimal('-0'), '0');
  assert.equal(canonicalDecimal('-0.00'), '0');
  assert.equal(canonicalDecimal('-0.0010'), '-0.001');
});

test('decimal: scientific notation expands deterministically', () => {
  assert.equal(canonicalDecimal('1.5e3'), '1500');
  assert.equal(canonicalDecimal('2.5E-2'), '0.025');
  assert.equal(canonicalDecimal('1e0'), '1');
  assert.equal(canonicalDecimal('-3.0e1'), '-30');
});

test('decimal: rejects non-numeric', () => {
  assert.equal(canonicalDecimal('abc'), null);
  assert.equal(canonicalDecimal(''), null);
  assert.equal(canonicalDecimal('1.2.3'), null);
});

test('NULL and empty string are distinct', () => {
  const nul = canonicalField(null, 'VARCHAR(10)');
  const empty = canonicalField('', 'VARCHAR(10)');
  assert.equal(nul.tag, TAG.NULL);
  assert.equal(empty.tag, TAG.STRING);
  // different tags => never collide
  assert.notEqual(nul.tag, empty.tag);
});

test('empty string becomes NULL only when configured', () => {
  const v = canonicalField('', 'VARCHAR(10)', { treatEmptyStringAsNull: true });
  assert.equal(v.tag, TAG.NULL);
});

test('numeric column: 1.50 and 1.5 canonicalise identically', () => {
  const a = canonicalField('1.50', 'NUMBER(10,2)');
  const b = canonicalField('1.5', 'NUMBER(10,2)');
  assert.equal(a.tag, TAG.NUMBER);
  assert.deepEqual(a.bytes, b.bytes);
});

test('timestamp: trailing fractional zeros stripped, naive not shifted', () => {
  assert.equal(canonicalTimestamp('2024-01-01 00:00:00.000'), '2024-01-01 00:00:00');
  assert.equal(canonicalTimestamp('2024-01-01T12:30:00'), '2024-01-01 12:30:00');
  assert.equal(canonicalTimestamp('2024-01-01'), '2024-01-01');
});

test('timestamp: explicit offset resolves to an instant', () => {
  // 2024-01-01 05:00:00+05:00 == 2024-01-01T00:00:00.000Z
  assert.equal(canonicalTimestamp('2024-01-01 05:00:00+05:00'), '2024-01-01T00:00:00.000Z');
});

test('type predicates', () => {
  assert.ok(isApproxType('FLOAT'));
  assert.ok(isApproxType('DOUBLE'));
  assert.ok(!isApproxType('NUMBER(10,2)'));
  assert.ok(isLobType('VARCHAR(16777216)'));
  assert.ok(isLobType('VARIANT'));
  assert.ok(!isLobType('VARCHAR(40)'));
});

test('float column emits a FLOAT tag (excluded from exact comparison)', () => {
  const v = canonicalField('3.14159', 'FLOAT');
  assert.equal(v.tag, TAG.FLOAT);
});

test('null-token strings map to NULL', () => {
  assert.equal(canonicalField('\\N', 'VARCHAR(10)').tag, TAG.NULL);
  assert.equal(canonicalField('NULL', 'VARCHAR(10)').tag, TAG.NULL);
});

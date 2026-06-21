// diagnosis.test.js — the discrepancy-classification engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyField, diagnoseRecordPair, createDiagnoser, SEVERITY } from '../src/diagnosis.js';

const cls = (s, t, type, opts) => { const f = classifyField(s, t, type, opts); return f && f.class; };

test('equal-under-canon returns null (not a divergence)', () => {
  assert.equal(classifyField('1.50', '1.5', 'NUMBER(12,2)'), null);
  assert.equal(classifyField('x', 'x', 'VARCHAR(20)'), null);
});

test('null introduced / removed', () => {
  assert.equal(cls('x', null, 'VARCHAR(20)'), 'NULL_INTRODUCED');
  assert.equal(cls('x', '\\N', 'VARCHAR(20)'), 'NULL_INTRODUCED'); // \N is a null token
  assert.equal(cls(null, 'x', 'VARCHAR(20)'), 'NULL_REMOVED');
});

test('numeric: sign flip, magnitude shift, precision loss, plain change', () => {
  assert.equal(cls('100.00', '-100.00', 'NUMBER(12,2)'), 'SIGN_FLIP');
  assert.equal(cls('1000', '100', 'NUMBER(10)'), 'MAGNITUDE_SHIFT'); // 10x — unit/decimal error
  assert.equal(cls('12.345', '12.35', 'NUMBER(12,3)'), 'PRECISION_LOSS');
  assert.equal(cls('100', '137', 'NUMBER(10)'), 'NUMERIC_VALUE_CHANGED');
});

test('approx numeric drift', () => {
  assert.equal(cls('1.0', '1.5', 'FLOAT'), 'FLOAT_DRIFT');
});

test('timestamps: timezone shift, sub-second truncation, date field swap', () => {
  assert.equal(cls('2026-01-01 12:00:00', '2026-01-01 17:00:00', 'TIMESTAMP_NTZ'), 'TIMEZONE_SHIFT');
  assert.equal(cls('2026-01-01 12:00:00.123', '2026-01-01 12:00:00', 'TIMESTAMP_NTZ'), 'SUBSECOND_TRUNCATION');
  assert.equal(cls('2026-03-04', '2026-04-03', 'DATE'), 'DATE_FIELD_SWAP');
});

test('strings: whitespace, case, truncation, encoding, plain change', () => {
  assert.equal(cls('abc', 'abc ', 'VARCHAR(20)'), 'WHITESPACE_DIVERGENCE');
  assert.equal(cls('Abc', 'abc', 'VARCHAR(20)'), 'CASE_DIVERGENCE');
  assert.equal(cls('hello world', 'hello', 'VARCHAR(50)'), 'STRING_TRUNCATION');
  assert.equal(cls('café', 'cafÃ©', 'VARCHAR(50)'), 'ENCODING_CORRUPTION');
  assert.equal(cls('apple', 'orange', 'VARCHAR(20)'), 'VALUE_CHANGED');
});

test('large objects: truncation', () => {
  assert.equal(cls('abcdefghij', 'abc', 'CLOB'), 'LOB_TRUNCATION');
});

test('default substitution: NULL replaced by a sentinel', () => {
  assert.equal(cls(null, '0', 'NUMBER(10)'), 'DEFAULT_SUBSTITUTION');
  assert.equal(cls(null, 'UNKNOWN', 'VARCHAR(20)'), 'DEFAULT_SUBSTITUTION');
  assert.equal(cls(null, '1900-01-01', 'DATE'), 'DEFAULT_SUBSTITUTION');
  assert.equal(cls(null, 'Priya', 'VARCHAR(20)'), 'NULL_REMOVED'); // a real value, not a sentinel
});

test('numeric truncation toward zero is distinct from rounding', () => {
  assert.equal(cls('12.349', '12.34', 'NUMBER(12,3)'), 'NUMERIC_TRUNCATION'); // round would give 12.35
  assert.equal(cls('12.345', '12.35', 'NUMBER(12,3)'), 'PRECISION_LOSS');     // genuine rounding
});

test('numeric formatting: separators and currency symbols', () => {
  assert.equal(cls('1,234.50', '1234.5', 'VARCHAR(20)'), 'NUMERIC_FORMATTING');
  assert.equal(cls('₹50.00', '50', 'VARCHAR(20)'), 'NUMERIC_FORMATTING');
});

test('leading-zero loss on identifier columns', () => {
  assert.equal(cls('007', '7', 'VARCHAR(10)'), 'LEADING_ZERO_LOSS');
  assert.equal(cls('00123450', '123450', 'VARCHAR(20)'), 'LEADING_ZERO_LOSS');
  assert.equal(cls('12', '13', 'VARCHAR(10)'), 'VALUE_CHANGED'); // not a zero-padding case
});

test('trailing sign (mainframe/COBOL) not converted', () => {
  assert.equal(cls('123-', '-123', 'VARCHAR(20)'), 'TRAILING_SIGN');
  assert.equal(cls('1,234.5-', '-1234.5', 'VARCHAR(20)'), 'TRAILING_SIGN');
});

test('boolean representation drift vs a real flip', () => {
  assert.equal(cls('Y', 'true', 'VARCHAR(5)'), 'BOOLEAN_REPRESENTATION');
  assert.equal(cls('N', 'false', 'VARCHAR(5)'), 'BOOLEAN_REPRESENTATION');
  assert.equal(cls('Y', 'N', 'VARCHAR(5)'), 'VALUE_CHANGED'); // opposite truth = real change
});

test('unicode normalization (NFC vs NFD) and control characters', () => {
  assert.equal(cls('caf\u00e9', 'cafe\u0301', 'VARCHAR(50)'), 'UNICODE_NORMALIZATION'); // é composed vs decomposed
  assert.equal(cls('ab\u0000c', 'abc', 'VARCHAR(50)'), 'CONTROL_CHARACTER');
});

test('encoding corruption is not mistaken for normalization', () => {
  assert.equal(cls('café', 'cafÃ©', 'VARCHAR(50)'), 'ENCODING_CORRUPTION');
});

test('diagnoseRecordPair only reports columns that actually differ', () => {
  const cols = ['id', 'amount', 'note'];
  const types = { id: 'NUMBER(10)', amount: 'NUMBER(12,2)', note: 'VARCHAR(50)' };
  const src = { id: '1', amount: '10.00', note: 'hello' };
  const tgt = { id: '1', amount: '1000.00', note: 'hello' }; // only amount differs (100x)
  const f = diagnoseRecordPair(src, tgt, cols, types);
  assert.equal(f.length, 1);
  assert.equal(f[0].column, 'amount');
  assert.equal(f[0].class, 'MAGNITUDE_SHIFT');
});

test('accumulator builds a severity-ranked histogram and a headline', () => {
  const cols = ['amount', 'sys'];
  const types = { amount: 'NUMBER(12,2)', sys: 'VARCHAR(20)' };
  const d = createDiagnoser({ columns: cols, colTypes: types });
  d.add('id=1', { amount: '10.00', sys: 'A' }, { amount: '1000.00', sys: 'A' });   // MAGNITUDE_SHIFT (critical)
  d.add('id=2', { amount: '5.00', sys: 'A' }, { amount: '5.00', sys: 'A ' });        // WHITESPACE (low)
  d.add('id=3', { amount: '5.00', sys: 'Bob' }, { amount: '5.00', sys: 'bob' });     // CASE (low)
  const out = d.finalize(3);
  assert.equal(out.keysDiagnosed, 3);
  assert.equal(out.byClass[0].class, 'MAGNITUDE_SHIFT'); // critical sorts first
  assert.equal(out.severityHeadline.topSeverity, SEVERITY.CRITICAL);
  assert.equal(out.severityHeadline.bySeverity.critical, 1);
  assert.equal(out.severityHeadline.bySeverity.low, 2);
  assert.match(out.severityHeadline.interpretation, /do not sign off/i);
});

test('a cosmetic-only run reads as potentially sign-off-able', () => {
  const cols = ['sys'];
  const types = { sys: 'VARCHAR(20)' };
  const d = createDiagnoser({ columns: cols, colTypes: types });
  d.add('id=1', { sys: 'A' }, { sys: 'A ' });
  d.add('id=2', { sys: 'Bob' }, { sys: 'bob' });
  const out = d.finalize(2);
  assert.match(out.severityHeadline.interpretation, /cosmetic/i);
});

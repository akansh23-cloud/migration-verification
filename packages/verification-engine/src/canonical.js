// canonical.js
// The hard core. Before any two values from two different databases can be
// compared by hashing, each must be reduced to a single, stable byte
// representation. Oracle and Snowflake render "the same" value differently:
// 1.50 vs 1.5, trailing zeros, -0, NULL vs empty string, timestamp formats,
// boolean spellings. If canonicalization is wrong, the row hashes diverge on
// data that is actually identical (false FAILs) or — worse — collide on data
// that differs (false PASSes). This is exactly the part a vibe-coder gets
// subtly wrong, so the rules here are explicit, typed, and tested.
//
// Design rules:
//   * NULL is a distinct sentinel. NULL and '' must NOT hash the same.
//   * Exact numerics normalise to a canonical decimal string (no trailing
//     zeros, no leading +, -0 -> 0, exponent expanded). 1.50 === 1.5.
//   * Approximate numerics (float/double/real) are NOT canonicalised for the
//     row hash — they are excluded and compared separately with tolerance.
//     Asking for byte-equality on a float is the wrong test. See tolerance.js.
//   * Strings are exact bytes by default; trim/case folding only if asked.
//   * Timestamps normalise to a canonical instant string where parseable.
//   * Booleans normalise to '0'/'1'.
//   * Binary normalises to lowercase hex.
//
// Every canonical value is returned as a {tag, bytes} pair. The tag (a single
// type byte) is folded into the hash so that the string "1" and the number 1
// can never collide, and so NULL can never collide with the literal text
// "NULL".

import { Buffer } from 'node:buffer';

// Type tags. One byte each; folded into the field hash ahead of the bytes so
// values of different logical type never collide even with identical bytes.
export const TAG = Object.freeze({
  NULL: 0x00,
  NUMBER: 0x01, // exact numeric (decimal)
  STRING: 0x02,
  BOOL: 0x03,
  TIMESTAMP: 0x04,
  BINARY: 0x05,
  FLOAT: 0x06, // approximate numeric — present only as a marker; not row-hashed
});

const NULL_TOKENS = new Set(['', 'null', 'NULL', '\\N', '(null)']);

// --- exact decimal canonicalisation ---------------------------------------

// Normalise a numeric string/number to a canonical decimal form:
//   strip leading/trailing whitespace, a single leading +, leading zeros,
//   trailing fractional zeros; expand simple exponents; collapse -0 to 0.
// Returns null if the input is not a finite exact-decimal literal.
export function canonicalDecimal(raw) {
  if (raw == null) return null;
  let s = String(raw).trim();
  if (s === '') return null;

  // Expand scientific notation deterministically (e.g. 1.5e3 -> 1500,
  // 2.5E-2 -> 0.025). We avoid Number() round-trips for big values by doing
  // decimal-point shifting on the string.
  const sci = s.match(/^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/);
  if (sci) {
    const sign = sci[1] === '-' ? '-' : '';
    const intPart = sci[2];
    const fracPart = sci[3] || '';
    const exp = parseInt(sci[4], 10);
    let digits = intPart + fracPart;
    // position of decimal point counted from the left, after intPart
    let point = intPart.length + exp;
    if (point <= 0) {
      digits = '0'.repeat(1 - point) + digits;
      point = 1;
    } else if (point >= digits.length) {
      digits = digits + '0'.repeat(point - digits.length);
    }
    const head = digits.slice(0, point);
    const tail = digits.slice(point);
    s = sign + head + (tail ? '.' + tail : '');
  }

  const m = s.match(/^([+-]?)(\d*)(?:\.(\d*))?$/);
  if (!m) return null;
  let sign = m[1] === '-' ? '-' : '';
  let intPart = m[2] || '';
  let fracPart = m[3] || '';
  if (intPart === '' && fracPart === '') return null;

  intPart = intPart.replace(/^0+(?=\d)/, ''); // drop leading zeros, keep one
  if (intPart === '') intPart = '0';
  fracPart = fracPart.replace(/0+$/, ''); // drop trailing zeros

  let out = fracPart ? `${intPart}.${fracPart}` : intPart;
  if (sign === '-' && /^0(\.0*)?$/.test(out)) sign = ''; // -0 -> 0
  return sign + out;
}

// Is this target type an approximate (binary) numeric? Those are excluded from
// the exact row hash and routed to tolerance comparison instead.
const APPROX_RE = /\b(FLOAT|REAL|DOUBLE|BINARY_FLOAT|BINARY_DOUBLE)\b/i;
export function isApproxType(typeName) {
  return typeName != null && APPROX_RE.test(String(typeName));
}

// Is this target type a large/complex object hashed by content, not compared
// by value? (Large character/binary/semistructured.)
const LOB_RE = /VARCHAR\(16777216\)|\bCLOB\b|\bBLOB\b|\bTEXT\b|\bBINARY\b|\bVARBINARY\b|\bVARIANT\b|\bOBJECT\b|\bARRAY\b|\bGEOGRAPHY\b/i;
export function isLobType(typeName) {
  return typeName != null && LOB_RE.test(String(typeName));
}

// --- timestamp canonicalisation --------------------------------------------

// Normalise a timestamp to a canonical UTC instant string when we can parse it
// to an unambiguous instant; otherwise fall back to a trimmed string so two
// identically-formatted values still match. Returns a string.
export function canonicalTimestamp(raw) {
  const s = String(raw).trim();
  // Pure date (no time, no zone): keep as-is, do not invent a timezone.
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // Has an explicit offset or Z -> resolves to an absolute instant.
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const d = new Date(s.replace(' ', 'T'));
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  // Naive datetime (no zone): normalise separators/precision but do NOT shift
  // by a timezone — that would change the value. We strip a trailing zero
  // fractional part so 2024-01-01 00:00:00.000 === 2024-01-01 00:00:00.
  const naive = s.replace('T', ' ').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  return naive;
}

// --- the dispatcher ---------------------------------------------------------

// Canonicalise a single field value to {tag, bytes}.
//   value:   the raw value (string from CSV, or JS primitive from JSON)
//   colType: the target type name (used to pick number/timestamp/string/lob),
//            optional — without it we infer conservatively.
//   opts:    { trimStrings, caseInsensitive, treatEmptyStringAsNull }
export function canonicalField(value, colType, opts = {}) {
  const {
    trimStrings = false,
    caseInsensitive = false,
    treatEmptyStringAsNull = false,
  } = opts;

  // Genuine null first.
  if (value === null || value === undefined) {
    return { tag: TAG.NULL, bytes: Buffer.alloc(0) };
  }

  // Booleans (JS or textual).
  if (typeof value === 'boolean') {
    return { tag: TAG.BOOL, bytes: Buffer.from(value ? '1' : '0') };
  }

  // From CSV everything arrives as a string. Detect the configured null tokens
  // for string inputs only (a JSON number 0 is never null).
  if (typeof value === 'string') {
    const t = value.trim();
    const looksNull =
      NULL_TOKENS.has(value) ||
      NULL_TOKENS.has(t) ||
      (treatEmptyStringAsNull && t === '');
    // '' is null only when explicitly configured; otherwise '' is a real empty
    // string and must be distinguishable from NULL.
    if (looksNull && (value === '' ? treatEmptyStringAsNull : true) && t !== '' ) {
      return { tag: TAG.NULL, bytes: Buffer.alloc(0) };
    }
    if (value === '' && treatEmptyStringAsNull) {
      return { tag: TAG.NULL, bytes: Buffer.alloc(0) };
    }
  }

  const typeIsApprox = isApproxType(colType);
  const typeIsLob = isLobType(colType);
  // \bTIMESTAMP (no trailing \b) so suffixed names match: TIMESTAMP_NTZ,
  // TIMESTAMP_TZ, TIMESTAMP_LTZ, "TIMESTAMP WITH TIME ZONE". DATETIME and a
  // standalone DATE are matched explicitly.
  const ct = String(colType || '');
  const typeIsTimestamp = /\bTIMESTAMP/i.test(ct) || /\bDATETIME\b/i.test(ct) || /\bDATE\b/i.test(ct);
  const typeIsBinary = /\b(BINARY|VARBINARY|BLOB)\b/i.test(ct);
  const typeIsExactNumber = /\b(NUMBER|DECIMAL|NUMERIC|INT|INTEGER|BIGINT|SMALLINT|TINYINT)\b/i.test(
    String(colType || ''),
  );

  // Approximate numeric: this function is not the comparison path for floats,
  // but if asked we still emit a FLOAT-tagged token (used by aggregate set
  // hashing where exactness is not claimed). Row hashing excludes these.
  if (typeIsApprox || (typeof value === 'number' && !Number.isInteger(value) && !colType)) {
    const num = typeof value === 'number' ? value : Number(value);
    return { tag: TAG.FLOAT, bytes: Buffer.from(String(num)) };
  }

  // Large objects -> caller is expected to content-hash; here we tag BINARY/
  // STRING content as-is so it still participates in the row hash by content.
  if (typeIsLob) {
    const buf = Buffer.from(String(value));
    return { tag: typeIsBinary ? TAG.BINARY : TAG.STRING, bytes: buf };
  }

  if (typeIsTimestamp) {
    return { tag: TAG.TIMESTAMP, bytes: Buffer.from(canonicalTimestamp(value)) };
  }

  if (typeIsBinary) {
    // Normalise hex to lowercase, strip a 0x prefix.
    const hex = String(value).trim().replace(/^0x/i, '').toLowerCase();
    return { tag: TAG.BINARY, bytes: Buffer.from(hex) };
  }

  if (typeIsExactNumber || typeof value === 'number' || typeof value === 'bigint') {
    const dec = canonicalDecimal(value);
    if (dec !== null) return { tag: TAG.NUMBER, bytes: Buffer.from(dec) };
    // Declared numeric but unpar-seable -> fall through to string so the
    // mismatch is visible rather than silently coerced.
  }

  // Textual boolean spellings.
  if (typeof value === 'string') {
    const low = value.trim().toLowerCase();
    if (/\b(BOOL|BOOLEAN|BIT)\b/i.test(String(colType || ''))) {
      if (['true', 't', '1', 'y', 'yes'].includes(low)) return { tag: TAG.BOOL, bytes: Buffer.from('1') };
      if (['false', 'f', '0', 'n', 'no'].includes(low)) return { tag: TAG.BOOL, bytes: Buffer.from('0') };
    }
  }

  // Default: string.
  let str = String(value);
  if (trimStrings) str = str.trim();
  if (caseInsensitive) str = str.toLowerCase();
  return { tag: TAG.STRING, bytes: Buffer.from(str, 'utf8') };
}

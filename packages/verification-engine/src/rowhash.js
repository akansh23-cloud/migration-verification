// rowhash.js
// Turns a record into (a) a stable key string and (b) a collision-resistant
// row hash, using the canonical byte forms from canonical.js.
//
// Two subtle correctness requirements:
//
//   1. Field-boundary safety. Naively hashing field1 + field2 lets the rows
//      ("ab","c") and ("a","bc") collide. We feed the hash a typed, length-
//      prefixed frame per field: [tag byte][4-byte big-endian length][bytes].
//      Concatenation can no longer be ambiguous.
//
//   2. Column-order independence of the *schema*, not the values. Two engines
//      may return columns in a different order. We hash fields in a fixed,
//      explicitly-supplied column order (the caller passes the comparison
//      column list), so source and target are framed identically regardless of
//      each engine's native column order.
//
// Approximate-numeric columns are excluded from the row hash (they go to
// tolerance.js). The set of hashed columns is returned so the result is
// auditable: "this hash covers columns X, Y, Z; columns P, Q were compared by
// tolerance."
//
// We also expose fnv1a64, a fast non-cryptographic 64-bit hash used for two
// things where cryptographic strength is unnecessary but determinism across
// machines is essential: sampling selection (hash the key, take it mod N) and
// order-independent aggregate set hashing.

import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { canonicalField, isApproxType } from './canonical.js';

// 64-bit FNV-1a over a buffer, returned as a BigInt. Deterministic and
// endian-free (operates on bytes). Used for sampling and set hashing.
const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK64 = 0xffffffffffffffffn;

export function fnv1a64(buf) {
  let h = FNV_OFFSET;
  for (let i = 0; i < buf.length; i++) {
    h ^= BigInt(buf[i]);
    h = (h * FNV_PRIME) & MASK64;
  }
  return h;
}

export function fnv1a64Hex(strOrBuf) {
  const buf = Buffer.isBuffer(strOrBuf) ? strOrBuf : Buffer.from(String(strOrBuf), 'utf8');
  return fnv1a64(buf).toString(16).padStart(16, '0');
}

// Frame a canonical field into the hash: tag, then 4-byte length, then bytes.
function frame(hash, tag, bytes) {
  const header = Buffer.allocUnsafe(5);
  header.writeUInt8(tag, 0);
  header.writeUInt32BE(bytes.length, 1);
  hash.update(header);
  if (bytes.length) hash.update(bytes);
}

// Build the canonical key string for a record.
//   record:  object keyed by column name
//   keyCols: ordered array of key column names
//   colTypes: { colName: targetTypeName }
// The key is itself canonicalised so that a numeric key 1 and "1" align across
// engines, and field-framed so composite keys cannot collide.
export function rowKey(record, keyCols, colTypes = {}, opts = {}) {
  const h = createHash('sha256');
  for (const c of keyCols) {
    const { tag, bytes } = canonicalField(record[c], colTypes[c], opts);
    frame(h, tag, bytes);
  }
  // A short, comparable digest. 16 hex chars (64 bits) is ample to key a diff
  // map without bloating memory; collisions here only ever cause two distinct
  // keys to be compared, which the row hash would then catch.
  return h.digest('hex').slice(0, 16);
}

// Compute the full-row hash over the comparison columns, excluding approximate
// numerics. Returns { hash, hashedColumns, toleranceColumns }.
//   record:       object keyed by column name
//   columns:      ordered array of ALL comparison column names
//   colTypes:     { colName: targetTypeName }
export function rowHash(record, columns, colTypes = {}, opts = {}) {
  const h = createHash('sha256');
  const hashedColumns = [];
  const toleranceColumns = [];
  for (const c of columns) {
    if (isApproxType(colTypes[c])) {
      toleranceColumns.push(c);
      continue; // floats compared separately, never byte-hashed
    }
    const { tag, bytes } = canonicalField(record[c], colTypes[c], opts);
    frame(h, tag, bytes);
    hashedColumns.push(c);
  }
  return { hash: h.digest('hex'), hashedColumns, toleranceColumns };
}

// Content hash of a single (large) value — used for LOB reconciliation and to
// report value length so truncation is caught even when the hash matches a
// truncated copy on both sides is impossible.
export function contentHash(value) {
  const buf = Buffer.from(value == null ? '' : String(value), 'utf8');
  return { hash: createHash('sha256').update(buf).digest('hex'), length: buf.length };
}

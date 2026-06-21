// keyorder.js
// A total order over composite keys, used by the streaming merge-join and by
// the SQL connector's ORDER BY contract.
//
// The merge-join advances two key-sorted streams in lockstep, so it needs an
// ordering that is (a) total and deterministic and (b) CONSISTENT with the
// identity the rest of the engine uses for a key — i.e. two records rowKey()
// considers the same key must compare equal here, and vice versa. We get that
// by ordering on the SAME canonical field form rowKey is built from
// (canonical.js), not on raw input strings. Numeric key columns are ordered
// numerically (so a normal `ORDER BY id` matches); everything else is ordered
// by canonical bytes (so a binary/codepoint collation matches).
//
// The contract for a live SQL source is therefore explicit and standard:
// `ORDER BY <key cols>` with numeric columns ordered numerically and text
// columns under a binary/codepoint collation. orderBySQL() emits that clause.

import { TAG, canonicalField } from './canonical.js';

// Compare two canonical fields { tag, bytes }.
function compareField(a, b) {
  // NULLs sort first and are equal to each other.
  if (a.tag === TAG.NULL || b.tag === TAG.NULL) {
    if (a.tag === TAG.NULL && b.tag === TAG.NULL) return 0;
    return a.tag === TAG.NULL ? -1 : 1;
  }
  // Same numeric class: order numerically. Equal canonical decimals are also
  // byte-equal, so the numeric compare can never disagree with identity.
  if (a.tag === TAG.DECIMAL && b.tag === TAG.DECIMAL) {
    const na = Number(a.bytes.toString('utf8'));
    const nb = Number(b.bytes.toString('utf8'));
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na < nb ? -1 : 1;
    return Buffer.compare(a.bytes, b.bytes);
  }
  // Mixed tags: deterministic tie-break by tag number first.
  if (a.tag !== b.tag) return a.tag < b.tag ? -1 : 1;
  // Same non-numeric tag: lexicographic on canonical bytes.
  return Buffer.compare(a.bytes, b.bytes);
}

// Compare two records by an ordered list of key columns. Returns -1 | 0 | 1.
export function compareKeys(ra, rb, keyCols, colTypes = {}, opts = {}) {
  for (const c of keyCols) {
    const fa = canonicalField(ra[c], colTypes[c], opts);
    const fb = canonicalField(rb[c], colTypes[c], opts);
    const cmp = compareField(fa, fb);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

// Stable sort of an array of records by key (used by the file/in-memory path so
// the merge-join has a guaranteed ordering without a database).
export function sortByKey(rows, keyCols, colTypes = {}, opts = {}) {
  return rows
    .map((r, i) => [r, i])
    .sort((x, y) => {
      const c = compareKeys(x[0], y[0], keyCols, colTypes, opts);
      return c !== 0 ? c : x[1] - y[1];
    })
    .map((pair) => pair[0]);
}

// A human-readable label for a record's key, for discrepancy exemplars. The
// engine identifies keys internally by a digest (rowKey), which is right for a
// diff map but useless as evidence; a customer needs to see `id=20`, not a
// hash. Uses the raw input values, which is what a person reads.
export function keyLabel(record, keyCols) {
  return keyCols.map((c) => `${c}=${record[c]}`).join('|');
}

// The ORDER BY clause a live SQL source must apply so its stream matches this
// ordering. Text columns need a binary/codepoint collation to agree with the
// byte comparison above; numeric columns order numerically by default.
export function orderBySQL(keyCols, { textCollation = 'utf8' } = {}) {
  const cols = keyCols
    .map((c) => `${c}`)
    .join(', ');
  return {
    clause: `ORDER BY ${cols}`,
    note: `Text key columns must use a binary/codepoint collation (e.g. COLLATE '${textCollation}') so the database order matches the harness key order; numeric key columns order numerically by default.`,
  };
}

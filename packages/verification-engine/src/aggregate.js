// aggregate.js
// The cheap first gate. Before spending on a row-level diff, scan each side
// once and compute per-column aggregates, then compare. An aggregate mismatch
// fails fast AND localises the drift to a column ("SUM(balance) differs by
// 412.50"), which is far cheaper than a full hash diff and often enough to
// send a load back without any row-level work.
//
// One streaming pass per source. On a billion rows this is a single scan with
// O(columns) memory — no row retention. That is what makes it affordable to
// run on every load.
//
// Per column we keep aggregates appropriate to its class:
//   exact numeric : count(non-null), sum (exact via decimal accumulation),
//                   min, max
//   approx numeric: count(non-null), sum (float; compared with tolerance),
//                   min, max
//   string/other  : count(non-null), min/max length, and an ORDER-INDEPENDENT
//                   set hash (XOR of per-value 64-bit hashes) that catches a
//                   changed/missing/extra value without needing the data sorted
//   key columns   : count(distinct) is approximated by the same XOR set hash
//                   plus count; an exact distinct count would need to retain
//                   all keys, which defeats the single-pass guarantee.
//
// The XOR set hash is order-independent (a^b == b^a) so two engines returning
// rows in different orders still produce the same column fingerprint when the
// multiset of values matches. (XOR ignores duplicate pairs; we pair it with a
// summing fingerprint so an even number of duplicate changes can't hide.)

import { canonicalField, canonicalDecimal, isApproxType } from './canonical.js';
import { fnv1a64 } from './rowhash.js';
import { Buffer } from 'node:buffer';

const MASK64 = 0xffffffffffffffffn;

function classify(typeName) {
  if (isApproxType(typeName)) return 'approx';
  if (/\b(NUMBER|DECIMAL|NUMERIC|INT|INTEGER|BIGINT|SMALLINT|TINYINT)\b/i.test(String(typeName || ''))) {
    return 'exact';
  }
  return 'other';
}

// Exact decimal sum without floating error: accumulate as scaled BigInt at a
// fixed scale, tracking overflow of scale by widening. We keep up to 12
// fractional digits (ample for currency and most warehouse decimals); values
// with more scale are rounded into that and a flag is set.
const SUM_SCALE = 12;
const SUM_POW = 10n ** BigInt(SUM_SCALE);

function decToScaled(decStr) {
  // decStr is canonical decimal (see canonical.js): [-]int[.frac]
  const neg = decStr.startsWith('-');
  const body = neg ? decStr.slice(1) : decStr;
  const [int, frac = ''] = body.split('.');
  let fracPart = frac.slice(0, SUM_SCALE);
  const rounded = frac.length > SUM_SCALE;
  fracPart = fracPart.padEnd(SUM_SCALE, '0');
  const scaled = BigInt(int) * SUM_POW + BigInt(fracPart || '0');
  return { scaled: neg ? -scaled : scaled, rounded };
}

function scaledToDec(scaled) {
  const neg = scaled < 0n;
  let v = neg ? -scaled : scaled;
  const int = v / SUM_POW;
  const frac = (v % SUM_POW).toString().padStart(SUM_SCALE, '0').replace(/0+$/, '');
  return (neg ? '-' : '') + int.toString() + (frac ? '.' + frac : '');
}

// Create an accumulator over a fixed, ordered set of columns with types.
export function createAccumulator(columns, colTypes = {}, opts = {}) {
  const cols = {};
  for (const c of columns) {
    cols[c] = {
      cls: classify(colTypes[c]),
      nonNull: 0,
      // exact + approx sum (both via scaled BigInt — associative, so a
      // partitioned run combines to a byte-identical sum; see add()/finalize())
      sumScaled: 0n,
      sumRounded: false,
      // numeric extremes (kept as JS numbers for ordering; exact value
      // mismatches are caught by the row hash, this is a fast signal)
      min: null,
      max: null,
      // string length extremes
      minLen: null,
      maxLen: null,
      // order-independent fingerprints
      xor: 0n,
      sum64: 0n,
    };
  }
  let rows = 0;

  function add(record) {
    rows++;
    for (const c of columns) {
      const a = cols[c];
      const raw = record[c];
      const { tag, bytes } = canonicalField(raw, colTypes[c], opts);
      // NULL token (tag 0) does not count toward non-null or fingerprints.
      const isNull = tag === 0x00;
      if (isNull) continue;
      a.nonNull++;

      // order-independent fingerprint over the canonical bytes (+ tag)
      const fp = fnv1a64(Buffer.concat([Buffer.from([tag]), bytes]));
      a.xor ^= fp;
      a.sum64 = (a.sum64 + fp) & MASK64;

      if (a.cls === 'exact') {
        const dec = bytes.toString('utf8');
        try {
          const { scaled, rounded } = decToScaled(dec);
          a.sumScaled += scaled;
          if (rounded) a.sumRounded = true;
        } catch { /* non-decimal in a numeric column: row hash will catch */ }
        const n = Number(dec);
        if (Number.isFinite(n)) {
          a.min = a.min === null ? n : Math.min(a.min, n);
          a.max = a.max === null ? n : Math.max(a.max, n);
        }
      } else if (a.cls === 'approx') {
        // Approximate numerics are compared with tolerance, never byte-hashed.
        // The STORED sum, however, lands in the result JSON and therefore in the
        // evidenceHash, so it must be deterministic and ORDER-INDEPENDENT —
        // otherwise a partitioned run (summing per-partition, then combining)
        // could differ from a single pass in the last ULP and break the
        // "partitioned == single-pass hash" guarantee, because IEEE-754 addition
        // is not associative. We therefore accumulate the sum the same way as an
        // exact numeric: as a scaled BigInt over the value's canonical decimal
        // form (associative + commutative), and expose it as a Number at the end.
        // Tolerance comparison is unchanged; this only fixes how the sum is
        // accumulated and stored.
        const dec = canonicalDecimal(bytes.toString('utf8'));
        if (dec !== null) {
          try {
            const { scaled, rounded } = decToScaled(dec);
            a.sumScaled += scaled;
            if (rounded) a.sumRounded = true;
          } catch { /* non-decimal: leave the running sum unchanged */ }
        }
        const n = Number(bytes.toString('utf8'));
        if (Number.isFinite(n)) {
          a.min = a.min === null ? n : Math.min(a.min, n);
          a.max = a.max === null ? n : Math.max(a.max, n);
        }
      } else {
        const len = bytes.length;
        a.minLen = a.minLen === null ? len : Math.min(a.minLen, len);
        a.maxLen = a.maxLen === null ? len : Math.max(a.maxLen, len);
      }
    }
  }

  function finalize() {
    const out = { rows, columns: {} };
    for (const c of columns) {
      const a = cols[c];
      const col = { cls: a.cls, nonNull: a.nonNull, fingerprint: a.xor.toString(16).padStart(16, '0'), fingerprintSum: a.sum64.toString(16).padStart(16, '0') };
      if (a.cls === 'exact') {
        col.sum = scaledToDec(a.sumScaled);
        col.sumApprox = a.sumRounded;
        col.min = a.min;
        col.max = a.max;
      } else if (a.cls === 'approx') {
        // Number() of the canonical decimal of the order-independent BigInt sum:
        // deterministic regardless of accumulation order (see add()).
        col.sum = Number(scaledToDec(a.sumScaled));
        col.sumApprox = a.sumRounded;
        col.min = a.min;
        col.max = a.max;
      } else {
        col.minLen = a.minLen;
        col.maxLen = a.maxLen;
      }
      out.columns[c] = col;
    }
    return out;
  }

  return { add, finalize };
}

// Run an accumulator over a row iterator (sync iterable or array).
export function aggregate(rows, columns, colTypes = {}, opts = {}) {
  const acc = createAccumulator(columns, colTypes, opts);
  for (const r of rows) acc.add(r);
  return acc.finalize();
}

// Compare two aggregate summaries. floatTol applies to approx-numeric SUMs.
// Returns { ok, rowCount, checks: [...] } where each check has a verdict.
export function compareAggregates(srcAgg, tgtAgg, opts = {}) {
  const floatAtol = opts.floatAtol ?? 1e-6;
  const floatRtol = opts.floatRtol ?? 1e-9;
  const checks = [];

  // Row count: the headline gate.
  const rowMatch = srcAgg.rows === tgtAgg.rows;
  checks.push({
    check: 'row_count',
    column: null,
    verdict: rowMatch ? 'PASS' : 'FAIL',
    source: srcAgg.rows,
    target: tgtAgg.rows,
    detail: rowMatch ? 'Row counts match.' : `Row count differs by ${tgtAgg.rows - srcAgg.rows}.`,
  });

  const cols = Object.keys(srcAgg.columns);
  for (const c of cols) {
    const s = srcAgg.columns[c];
    const t = tgtAgg.columns[c];
    if (!t) {
      checks.push({ check: 'column_present', column: c, verdict: 'FAIL', detail: 'Column missing on target.' });
      continue;
    }
    // non-null counts
    if (s.nonNull !== t.nonNull) {
      checks.push({
        check: 'non_null_count', column: c, verdict: 'FAIL',
        source: s.nonNull, target: t.nonNull,
        detail: `Non-null count differs by ${t.nonNull - s.nonNull}.`,
      });
    }
    if (s.cls === 'exact') {
      if (s.sum !== t.sum) {
        checks.push({ check: 'sum', column: c, verdict: 'FAIL', source: s.sum, target: t.sum, detail: 'Exact-numeric SUM differs.' });
      }
      if (s.min !== t.min || s.max !== t.max) {
        checks.push({ check: 'min_max', column: c, verdict: 'FAIL', source: [s.min, s.max], target: [t.min, t.max], detail: 'MIN/MAX differs.' });
      }
    } else if (s.cls === 'approx') {
      const within = Math.abs((s.sum || 0) - (t.sum || 0)) <= floatAtol + floatRtol * Math.abs(t.sum || 0);
      if (!within) {
        checks.push({ check: 'sum_tol', column: c, verdict: 'FAIL', source: s.sum, target: t.sum, detail: 'Approx-numeric SUM differs beyond tolerance.' });
      }
    } else {
      // order-independent fingerprint catches any value-set difference
      if (s.fingerprint !== t.fingerprint || s.fingerprintSum !== t.fingerprintSum) {
        checks.push({ check: 'value_set', column: c, verdict: 'FAIL', source: s.fingerprint, target: t.fingerprint, detail: 'Value-set fingerprint differs (a value changed, was added, or dropped).' });
      }
      if (s.minLen !== t.minLen || s.maxLen !== t.maxLen) {
        checks.push({ check: 'length_range', column: c, verdict: 'WARN', source: [s.minLen, s.maxLen], target: [t.minLen, t.maxLen], detail: 'Min/max value length differs — possible truncation or padding.' });
      }
    }
  }

  const ok = checks.every((k) => k.verdict === 'PASS' || k.verdict === 'WARN');
  return { ok, rowCount: { source: srcAgg.rows, target: tgtAgg.rows, match: rowMatch }, checks };
}

// --- partition merge -------------------------------------------------------
// Combine two aggregate finalize() outputs for DISJOINT partitions of the same
// (single side of a) table into one output equal to a single-pass aggregate
// over the union. Every per-column aggregate is associative + commutative:
//   nonNull          -> add
//   exact/approx sum -> add (re-parsed from the canonical decimal into the same
//                       scaled BigInt, so addition is exact and order-free)
//   min / max        -> Math.min / Math.max
//   minLen / maxLen  -> Math.min / Math.max
//   fingerprint(XOR) -> XOR        (a ^ b == b ^ a)
//   fingerprintSum   -> add mod 2^64
// Because the inputs are themselves order-free fingerprints, the merge is
// independent of how the rows were split — which is exactly what lets a
// partitioned, parallel run reproduce a single pass byte-for-byte.
function reDec(decStr) {
  // canonical decimal string -> scaled BigInt (same scale as the accumulator)
  return decToScaled(decStr).scaled;
}
function combineColumn(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = { cls: a.cls, nonNull: a.nonNull + b.nonNull };
  // both order-independent fingerprints are always present
  out.fingerprint = ((BigInt('0x' + a.fingerprint) ^ BigInt('0x' + b.fingerprint)) & MASK64)
    .toString(16).padStart(16, '0');
  out.fingerprintSum = ((BigInt('0x' + a.fingerprintSum) + BigInt('0x' + b.fingerprintSum)) & MASK64)
    .toString(16).padStart(16, '0');
  if (a.cls === 'exact' || a.cls === 'approx') {
    const sum = scaledToDec(reDec(String(canonicalDecimal(String(a.sum)) ?? '0')) + reDec(String(canonicalDecimal(String(b.sum)) ?? '0')));
    out.sum = a.cls === 'approx' ? Number(sum) : sum;
    out.sumApprox = !!(a.sumApprox || b.sumApprox);
    out.min = a.min === null ? b.min : (b.min === null ? a.min : Math.min(a.min, b.min));
    out.max = a.max === null ? b.max : (b.max === null ? a.max : Math.max(a.max, b.max));
  } else {
    out.minLen = a.minLen === null ? b.minLen : (b.minLen === null ? a.minLen : Math.min(a.minLen, b.minLen));
    out.maxLen = a.maxLen === null ? b.maxLen : (b.maxLen === null ? a.maxLen : Math.max(a.maxLen, b.maxLen));
  }
  return out;
}

export function combineAggregateOutputs(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = { rows: a.rows + b.rows, columns: {} };
  const names = new Set([...Object.keys(a.columns), ...Object.keys(b.columns)]);
  // preserve a's column order, then any columns only in b
  const ordered = [...Object.keys(a.columns), ...Object.keys(b.columns).filter((c) => !a.columns[c])];
  for (const c of ordered) {
    if (!names.has(c)) continue;
    names.delete(c);
    out.columns[c] = combineColumn(a.columns[c], b.columns[c]);
  }
  return out;
}

// tolerance.js
// Approximate numerics (FLOAT/REAL/DOUBLE) must never be compared for exact
// equality — IEEE-754 round-trips through two engines differ in the last bits.
// They are excluded from the row hash (see rowhash.js) and compared here with
// a combined absolute + relative tolerance:
//
//     |a - b| <= atol + rtol * |b|
//
// NULL alignment is exact: NULL on one side and a number on the other is a
// mismatch, never "within tolerance". NaN compares equal only to NaN; +/-Inf
// compare equal to the same infinity.
//
// This is per-key: given two records sharing a key, it checks each approx
// column and reports the worst offenders so a failure points at the column and
// the magnitude, not just a boolean.

const DEFAULT_ATOL = 1e-6;
const DEFAULT_RTOL = 1e-9;

function parseNum(v) {
  if (v === null || v === undefined || v === '') return { isNull: true };
  if (typeof v === 'number') return { isNull: false, n: v };
  const s = String(v).trim().toLowerCase();
  if (['null', '\\n', '(null)'].includes(s)) return { isNull: true };
  if (s === 'nan') return { isNull: false, n: NaN };
  if (s === 'inf' || s === 'infinity' || s === '+inf') return { isNull: false, n: Infinity };
  if (s === '-inf' || s === '-infinity') return { isNull: false, n: -Infinity };
  const n = Number(s);
  return { isNull: false, n };
}

// Compare two scalar approx values. Returns { ok, reason, absDiff, relDiff }.
export function compareApprox(a, b, opts = {}) {
  const atol = opts.atol ?? DEFAULT_ATOL;
  const rtol = opts.rtol ?? DEFAULT_RTOL;
  const pa = parseNum(a);
  const pb = parseNum(b);

  if (pa.isNull || pb.isNull) {
    const ok = pa.isNull && pb.isNull;
    return { ok, reason: ok ? 'both null' : 'null mismatch', absDiff: null, relDiff: null };
  }
  if (Number.isNaN(pa.n) || Number.isNaN(pb.n)) {
    const ok = Number.isNaN(pa.n) && Number.isNaN(pb.n);
    return { ok, reason: ok ? 'both NaN' : 'NaN mismatch', absDiff: null, relDiff: null };
  }
  if (!Number.isFinite(pa.n) || !Number.isFinite(pb.n)) {
    const ok = pa.n === pb.n;
    return { ok, reason: ok ? 'equal infinity' : 'infinity mismatch', absDiff: null, relDiff: null };
  }
  const absDiff = Math.abs(pa.n - pb.n);
  const relDiff = pb.n === 0 ? (pa.n === 0 ? 0 : Infinity) : absDiff / Math.abs(pb.n);
  const ok = absDiff <= atol + rtol * Math.abs(pb.n);
  return { ok, reason: ok ? 'within tolerance' : 'exceeds tolerance', absDiff, relDiff };
}

// Compare the approx columns of two key-aligned records.
//   approxCols: array of column names that are approximate numerics
// Returns { ok, mismatches: [{ column, source, target, absDiff, relDiff }] }.
export function compareApproxRecord(srcRec, tgtRec, approxCols, opts = {}) {
  const mismatches = [];
  for (const c of approxCols) {
    const r = compareApprox(srcRec[c], tgtRec[c], opts);
    if (!r.ok) {
      mismatches.push({ column: c, source: srcRec[c], target: tgtRec[c], absDiff: r.absDiff, relDiff: r.relDiff, reason: r.reason });
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

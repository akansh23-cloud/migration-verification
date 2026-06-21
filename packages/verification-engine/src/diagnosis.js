// diagnosis.js
// The part that makes this a diagnostician, not just a detector — and the home
// of the one moat a pure-play verifier has that a system integrator structurally
// cannot build: an accumulating library of HOW migrations silently corrupt data.
//
// The engine (reconcile.js / mergejoin.js) localises a divergence to a key. This
// module says WHAT KIND of divergence it is and HOW MUCH IT MATTERS. A run with
// 10,000 whitespace-only divergences is a sign-off-with-a-note; a run with three
// decimal-place shifts is a units bug that misstates balances. Same mismatch
// count, opposite business meaning. That distinction is the product.
//
// Everything here is deterministic and explainable — no model in the path, same
// as the rest of the harness. Each classifier is a pure function of the two
// values and the column type. The taxonomy is deliberately a STARTER set meant
// to grow: every real migration teaches a new pattern, each new pattern is one
// more classifier, and every customer thereafter benefits. That compounding is
// the asset.

import { TAG, canonicalField, canonicalDecimal, isApproxType, isLobType } from './canonical.js';

export const SEVERITY = Object.freeze({
  COSMETIC: 'cosmetic', // representation-only, value preserved
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',         // likely data loss / wrong value
  CRITICAL: 'critical', // systematic, value-destroying (units, sign, swapped fields)
});

const SEV_RANK = { cosmetic: 0, low: 1, medium: 2, high: 3, critical: 4 };

// The catalogue. Each entry documents a known corruption class; the detectors
// below produce these. Exported so a report or a customer can see the full
// vocabulary the harness reasons in.
export const CLASSES = Object.freeze({
  NULL_INTRODUCED:        { severity: SEVERITY.HIGH,     summary: 'Value present in source became NULL in target (data loss).' },
  NULL_REMOVED:           { severity: SEVERITY.HIGH,     summary: 'NULL in source became a value in target (default injected or fabricated).' },
  DEFAULT_SUBSTITUTION:   { severity: SEVERITY.MEDIUM,   summary: 'NULL in source replaced by a sentinel default in target (0, empty, UNKNOWN, epoch date).' },
  SIGN_FLIP:              { severity: SEVERITY.HIGH,     summary: 'Numeric sign inverted.' },
  TRAILING_SIGN:          { severity: SEVERITY.MEDIUM,   summary: 'Mainframe/COBOL trailing sign ("123-") not converted to a leading sign.' },
  MAGNITUDE_SHIFT:        { severity: SEVERITY.CRITICAL, summary: 'Numeric off by a power of ten — decimal-place or unit error.' },
  PRECISION_LOSS:         { severity: SEVERITY.MEDIUM,   summary: 'Numeric rounded to fewer fractional digits (lossy).' },
  NUMERIC_TRUNCATION:     { severity: SEVERITY.MEDIUM,   summary: 'Numeric truncated toward zero rather than rounded (lossy).' },
  NUMERIC_FORMATTING:     { severity: SEVERITY.LOW,      summary: 'Same number, different formatting (thousands separators or currency symbol).' },
  LEADING_ZERO_LOSS:      { severity: SEVERITY.HIGH,     summary: 'Leading zeros dropped from an identifier stored as text (breaks joins on codes).' },
  NUMERIC_VALUE_CHANGED:  { severity: SEVERITY.HIGH,     summary: 'Numeric value differs and is not a clean rounding or scaling.' },
  FLOAT_DRIFT:            { severity: SEVERITY.HIGH,     summary: 'Approximate-numeric value differs beyond tolerance.' },
  BOOLEAN_REPRESENTATION: { severity: SEVERITY.LOW,      summary: 'Same truth value encoded differently (Y/N vs true/false vs 1/0).' },
  TIMEZONE_SHIFT:         { severity: SEVERITY.HIGH,     summary: 'Timestamp differs by whole hours — likely timezone misinterpretation.' },
  SUBSECOND_TRUNCATION:   { severity: SEVERITY.MEDIUM,   summary: 'Sub-second precision dropped from timestamp.' },
  DATE_FIELD_SWAP:        { severity: SEVERITY.CRITICAL, summary: 'Month and day transposed (MM/DD vs DD/MM).' },
  TIMESTAMP_VALUE_CHANGED:{ severity: SEVERITY.HIGH,     summary: 'Timestamp value differs.' },
  WHITESPACE_DIVERGENCE:  { severity: SEVERITY.LOW,      summary: 'Differs only in leading/trailing whitespace.' },
  UNICODE_NORMALIZATION:  { severity: SEVERITY.LOW,      summary: 'Same text in different Unicode normal forms (NFC vs NFD); visually identical, breaks exact joins.' },
  CONTROL_CHARACTER:      { severity: SEVERITY.LOW,      summary: 'Differs only by embedded control/non-printable characters.' },
  CASE_DIVERGENCE:        { severity: SEVERITY.LOW,      summary: 'Differs only in letter case.' },
  STRING_TRUNCATION:      { severity: SEVERITY.HIGH,     summary: 'Target is a truncated prefix of source (data loss).' },
  ENCODING_CORRUPTION:    { severity: SEVERITY.HIGH,     summary: 'Suspected character-encoding corruption (e.g. UTF-8 read as Latin-1).' },
  LOB_TRUNCATION:         { severity: SEVERITY.HIGH,     summary: 'Large object truncated (content hash and length differ).' },
  VALUE_CHANGED:          { severity: SEVERITY.HIGH,     summary: 'Values differ; no more specific pattern matched.' },
});

// --- small deterministic helpers (string math, no float where it matters) ---

function colClass(colType) {
  const t = String(colType || '');
  if (isApproxType(t)) return 'approx';
  if (isLobType(t) && !/VARCHAR\(\d+\)/i.test(t)) return 'lob';
  if (/\b(NUMBER|DECIMAL|NUMERIC|INT|INTEGER|BIGINT|SMALLINT|TINYINT)\b/i.test(t)) return 'exact';
  if (/\bTIMESTAMP/i.test(t) || /\bDATETIME\b/i.test(t) || /\bDATE\b/i.test(t)) return 'timestamp';
  return 'string';
}

function negateDec(d) { if (d === '0') return '0'; return d.startsWith('-') ? d.slice(1) : '-' + d; }
function fracLen(d) { const i = d.indexOf('.'); return i < 0 ? 0 : d.length - i - 1; }

function shiftDec(d, k) {
  const neg = d.startsWith('-'); const b = neg ? d.slice(1) : d;
  const [ip, fp = ''] = b.split('.');
  let digits = ip + fp;
  let point = ip.length + k;
  if (point <= 0) { digits = '0'.repeat(1 - point) + digits; point = 1; }
  else if (point >= digits.length) { digits = digits + '0'.repeat(point - digits.length); }
  const head = digits.slice(0, point); const tail = digits.slice(point);
  return canonicalDecimal((neg ? '-' : '') + head + (tail ? '.' + tail : ''));
}

function roundDec(d, places) {
  if (fracLen(d) <= places) return canonicalDecimal(d);
  const neg = d.startsWith('-'); const b = neg ? d.slice(1) : d;
  const [ip, fp = ''] = b.split('.');
  const keep = fp.slice(0, places);
  const nextDigit = fp.charCodeAt(places) - 48;
  let scaled = BigInt((ip || '0') + keep.padEnd(places, '0'));
  if (nextDigit >= 5) scaled += 1n;
  const s = scaled.toString().padStart(places + 1, '0');
  const ipart = s.slice(0, s.length - places) || '0';
  const fpart = places > 0 ? s.slice(s.length - places) : '';
  return canonicalDecimal((neg ? '-' : '') + ipart + (fpart ? '.' + fpart : ''));
}

// Truncate toward zero to `places` fractional digits (distinct from rounding).
function truncDec(d, places) {
  if (fracLen(d) <= places) return canonicalDecimal(d);
  const neg = d.startsWith('-'); const b = neg ? d.slice(1) : d;
  const [ip, fp = ''] = b.split('.');
  const keep = fp.slice(0, places);
  return canonicalDecimal((neg ? '-' : '') + ip + (keep ? '.' + keep : ''));
}

const TRUE_TOK = new Set(['y', 'yes', 'true', 't', '1']);
const FALSE_TOK = new Set(['n', 'no', 'false', 'f', '0']);
function boolTruth(s) { const v = String(s).trim().toLowerCase(); if (TRUE_TOK.has(v)) return true; if (FALSE_TOK.has(v)) return false; return null; }

// Strip thousands separators and currency symbols for a formatting-only compare.
function stripFormat(s) { return String(s).replace(/[\s,$€£¥₹]/g, ''); }
// Mainframe/COBOL trailing sign: "123-" / "1,234.5+" -> a canonical decimal.
function trailingSignToDec(s) {
  const m = String(s).trim().match(/^(\d[\d,]*\.?\d*)\s*([-+])$/);
  if (!m) return null;
  return canonicalDecimal((m[2] === '-' ? '-' : '') + m[1].replace(/,/g, ''));
}
function stripCtl(s) { return String(s).replace(/[\x00-\x1F\x7F]/g, ''); }
function stripZeros(s) { const z = String(s).replace(/^0+/, ''); return z === '' ? '0' : z; }

// Sentinel defaults an ETL commonly injects in place of NULL.
const SENTINELS = new Set([
  '', '0', '0.0', '-1', 'unknown', 'n/a', 'na', 'none', 'null',
  '9999-12-31', '1900-01-01', '1970-01-01',
  '1900-01-01 00:00:00', '1970-01-01 00:00:00', '1970-01-01t00:00:00',
]);
function isSentinel(v) { return v != null && SENTINELS.has(String(v).trim().toLowerCase()); }

function toInstant(raw) {
  let iso = String(raw).trim().replace(' ', 'T');
  if (!/[zZ]$|[+-]\d{2}:?\d{2}$/.test(iso)) iso += 'Z';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}
function ymd(raw) {
  const m = String(raw).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? { y: +m[1], mo: +m[2], d: +m[3] } : null;
}
const MOJIBAKE = /\uFFFD|Ã.|Â.|â€|Ð|Ñ/; // replacement char or classic UTF-8-as-Latin1 markers

// --- the classifier ---------------------------------------------------------

// Compare one column's source and target value. Returns a finding
// { class, severity, detail } or null when the two are canonically equal (i.e.
// this column is not the reason for the row mismatch).
export function classifyField(src, tgt, colType, opts = {}) {
  const fs = canonicalField(src, colType, opts);
  const ft = canonicalField(tgt, colType, opts);
  if (fs.tag === ft.tag && fs.bytes.equals(ft.bytes)) return null; // equal under canon

  if (fs.tag !== TAG.NULL && ft.tag === TAG.NULL) return mk('NULL_INTRODUCED');
  if (fs.tag === TAG.NULL && ft.tag !== TAG.NULL) return isSentinel(tgt) ? mk('DEFAULT_SUBSTITUTION', `NULL → ${tgt === '' ? '(empty)' : tgt}`) : mk('NULL_REMOVED');

  const cls = colClass(colType);

  if (cls === 'exact') {
    const a = canonicalDecimal(src); const b = canonicalDecimal(tgt);
    if (a != null && b != null && a !== b) {
      if (negateDec(a) === b) return mk('SIGN_FLIP', `${a} → ${b}`);
      for (let k = -6; k <= 6; k++) {
        if (k === 0) continue;
        if (shiftDec(b, k) === a) {
          const factor = k > 0 ? `10^${k}` : `10^${k}`;
          return mk('MAGNITUDE_SHIFT', `source is ${factor}× target (${a} vs ${b})`);
        }
      }
      const tf = fracLen(b);
      if (tf < fracLen(a) && roundDec(a, tf) === b) {
        return mk('PRECISION_LOSS', `${a} rounded to ${tf} dp → ${b}`);
      }
      if (tf < fracLen(a) && truncDec(a, tf) === b) {
        return mk('NUMERIC_TRUNCATION', `${a} truncated to ${tf} dp → ${b}`);
      }
      const delta = Number(a) - Number(b);
      return mk('NUMERIC_VALUE_CHANGED', `${a} vs ${b} (Δ ${Number.isFinite(delta) ? delta : '?'})`);
    }
    // not both parseable as decimals -> fall through to generic
  } else if (cls === 'approx') {
    const a = Number(src); const b = Number(tgt);
    const atol = opts.atol ?? 1e-6;
    const rtol = opts.rtol ?? 1e-9;
    // Within tolerance, two correct engines simply render a float differently;
    // that is not a finding. Only flag drift that exceeds tolerance.
    if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= atol + rtol * Math.abs(b)) return null;
    const absDiff = Math.abs(a - b);
    return mk('FLOAT_DRIFT', `${a} vs ${b} (|Δ| ${Number.isFinite(absDiff) ? absDiff.toPrecision(3) : '?'})`);
  } else if (cls === 'timestamp') {
    const ia = toInstant(src); const ib = toInstant(tgt);
    if (ia != null && ib != null && ia !== ib) {
      const hours = (ib - ia) / 3600000;
      if (Math.abs(hours - Math.round(hours)) < 1e-9 && Math.abs(Math.round(hours)) >= 1 && Math.abs(Math.round(hours)) <= 14) {
        return mk('TIMEZONE_SHIFT', `${Math.round(hours) > 0 ? '+' : ''}${Math.round(hours)}h (${src} vs ${tgt})`);
      }
    }
    const da = ymd(src); const db = ymd(tgt);
    if (da && db && da.y === db.y && da.mo === db.d && da.d === db.mo && da.mo !== da.d) {
      return mk('DATE_FIELD_SWAP', `${src} vs ${tgt} (month/day transposed)`);
    }
    // sub-second precision dropped: equal once fractional seconds removed
    const stripFrac = (s) => String(s).replace(/(\.\d+)/, '');
    if (stripFrac(src) === stripFrac(tgt) && String(src) !== String(tgt)) {
      return mk('SUBSECOND_TRUNCATION', `${src} → ${tgt}`);
    }
    return mk('TIMESTAMP_VALUE_CHANGED', `${src} vs ${tgt}`);
  } else if (cls === 'lob') {
    const ls = String(src ?? ''); const lt = String(tgt ?? '');
    if (lt.length < ls.length && ls.startsWith(lt)) return mk('LOB_TRUNCATION', `${ls.length} → ${lt.length} chars`);
    return mk('VALUE_CHANGED');
  }

  // string / other
  const ss = String(src ?? ''); const ts = String(tgt ?? '');
  if (ss.trim() === ts.trim() && ss !== ts) return mk('WHITESPACE_DIVERGENCE');
  if (ss.normalize('NFC') === ts.normalize('NFC')) return mk('UNICODE_NORMALIZATION', `same text, different Unicode form`);
  if (stripCtl(ss) === stripCtl(ts) && ss !== ts) return mk('CONTROL_CHARACTER', `embedded control characters differ`);
  if (ss.toLowerCase() === ts.toLowerCase()) return mk('CASE_DIVERGENCE', `"${ss}" vs "${ts}"`);
  { const ba = boolTruth(ss); const bb = boolTruth(ts); if (ba !== null && bb !== null && ba === bb) return mk('BOOLEAN_REPRESENTATION', `"${ss}" vs "${ts}" (both = ${ba})`); }
  if (/^\d+$/.test(ss) && /^\d+$/.test(ts) && stripZeros(ss) === stripZeros(ts)) return mk('LEADING_ZERO_LOSS', `"${ss}" → "${ts}"`);
  { const fa = canonicalDecimal(stripFormat(ss)); const fb = canonicalDecimal(stripFormat(ts)); if (fa != null && fb != null && fa === fb) return mk('NUMERIC_FORMATTING', `"${ss}" vs "${ts}"`); }
  { const sa = trailingSignToDec(ss); const sb = trailingSignToDec(ts);
    const oa = sa != null ? canonicalDecimal(stripFormat(ts)) : null;
    const ob = sb != null ? canonicalDecimal(stripFormat(ss)) : null;
    if ((sa != null && oa != null && sa === oa) || (sb != null && ob != null && sb === ob)) return mk('TRAILING_SIGN', `"${ss}" vs "${ts}"`); }
  if (ts.length < ss.length && ss.startsWith(ts)) return mk('STRING_TRUNCATION', `"${ss}" → "${ts}" (${ss.length}→${ts.length} chars)`);
  if (MOJIBAKE.test(ss) !== MOJIBAKE.test(ts)) return mk('ENCODING_CORRUPTION', `"${ss}" vs "${ts}"`);
  return mk('VALUE_CHANGED', `"${truncate(ss)}" vs "${truncate(ts)}"`);
}

function truncate(s, n = 40) { return s.length > n ? s.slice(0, n) + '…' : s; }
function mk(cls, detail) {
  const def = CLASSES[cls];
  return { class: cls, severity: def.severity, detail: detail || def.summary };
}

// Classify every differing column of a row pair. Returns an array of findings,
// each { column, class, severity, source, target, detail }.
export function diagnoseRecordPair(srcRec, tgtRec, columns, colTypes = {}, opts = {}) {
  const findings = [];
  for (const c of columns) {
    const f = classifyField(srcRec ? srcRec[c] : null, tgtRec ? tgtRec[c] : null, colTypes[c], opts);
    if (f) findings.push({ column: c, class: f.class, severity: f.severity, source: srcRec ? srcRec[c] : null, target: tgtRec ? tgtRec[c] : null, detail: f.detail });
  }
  return findings;
}

// Streaming accumulator. add() is called once per divergent key with both rows
// in hand (the engine has them at that moment), so diagnosis costs O(classes)
// memory plus a capped list of detailed exemplars.
export function createDiagnoser({ cap = 50, columns, colTypes = {}, opts = {}, atol, rtol } = {}) {
  const fieldOpts = { ...opts, atol, rtol };
  const byClass = {};
  const bySeverity = { cosmetic: 0, low: 0, medium: 0, high: 0, critical: 0 };
  const detailed = [];
  let keysDiagnosed = 0;
  let findingsTotal = 0;

  function add(key, srcRec, tgtRec) {
    const findings = diagnoseRecordPair(srcRec, tgtRec, columns, colTypes, fieldOpts);
    if (!findings.length) return;
    keysDiagnosed++;
    for (const f of findings) {
      findingsTotal++;
      bySeverity[f.severity]++;
      const e = byClass[f.class] || (byClass[f.class] = { count: 0, severity: f.severity, example: null });
      e.count++;
      if (!e.example) e.example = { key, column: f.column, source: f.source, target: f.target, detail: f.detail };
    }
    if (detailed.length < cap) detailed.push({ key, findings });
  }

  function finalize(totalMismatched) {
    const classList = Object.keys(byClass)
      .map((k) => ({ class: k, count: byClass[k].count, severity: byClass[k].severity, summary: CLASSES[k].summary, example: byClass[k].example }))
      .sort((a, b) => (SEV_RANK[b.severity] - SEV_RANK[a.severity]) || (b.count - a.count));

    const top = classList[0] ? classList[0].severity : null;
    const onlyCosmetic = findingsTotal > 0 && classList.every((c) => SEV_RANK[c.severity] <= SEV_RANK.low);
    let interpretation;
    if (findingsTotal === 0) interpretation = 'No divergences to diagnose.';
    else if (top === SEVERITY.CRITICAL) interpretation = 'Critical divergences present (systematic value corruption) — do not sign off; fix the transform and re-run.';
    else if (onlyCosmetic) interpretation = 'All divergences are cosmetic (whitespace/case/precision); a review policy may permit sign-off with a documented note.';
    else interpretation = 'Value-changing divergences present; investigate the flagged columns before sign-off.';

    return {
      keysDiagnosed,
      findingsTotal,
      diagnosedSample: totalMismatched != null && keysDiagnosed < totalMismatched,
      severityHeadline: { topSeverity: top, bySeverity, interpretation },
      byClass: classList,
      exemplars: detailed,
    };
  }

  return { add, finalize };
}

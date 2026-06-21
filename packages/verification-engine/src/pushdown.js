// pushdown.js
// Push the CHEAP gate INTO the warehouse instead of pulling rows.
//
// For a very large table, the first question — "do the two sides even have the
// same row count, the same SUM(balance), the same MIN/MAX?" — can be answered by
// a single aggregate query on each side that the engine returns in milliseconds,
// long before (and often instead of) streaming a billion rows. This module
// builds that SQL and compares the two sides.
//
// IMPORTANT — this is an ADVISORY PRE-GATE, deliberately kept OUT of the
// evidenceHash path. The authoritative aggregate in the result is the engine's
// own single-pass scan, which also computes the order-independent value-set
// FINGERPRINTS that a warehouse cannot reproduce (they are an fnv1a64 XOR over
// canonical bytes). A pushed-down SUM differing is a true, fast FAIL signal; a
// pushed-down SUM matching does NOT by itself prove row-level equality, so it
// never substitutes for the hashed diff or changes the signed evidence. Counts,
// hashes, and verdicts in the bundle remain engine-owned and deterministic.
//
// COUNT(*) pushdown, by contrast, feeds the deterministic sample plan directly
// (planSample needs the row count) and is exact — the connectors already expose
// count(); countPushdown() is the thin wrapper the runner/CLI use.

// Build the aggregate-gate SELECT for one side. Numeric columns get
// SUM/MIN/MAX/COUNT(non-null); other columns get COUNT(non-null) (a SUM/MIN/MAX
// over text is engine-specific, so we keep the portable subset). The column list
// + their types come from the run's colTypes.
export function aggregateGateSQL(table, columns, colTypes = {}, where = null) {
  const isNumeric = (t) => /\b(NUMBER|DECIMAL|NUMERIC|INT|INTEGER|BIGINT|SMALLINT|TINYINT|FLOAT|REAL|DOUBLE|BINARY_FLOAT|BINARY_DOUBLE)\b/i.test(String(t || ''));
  const sel = ['COUNT(*) AS row_count'];
  for (const c of columns) {
    sel.push(`COUNT(${c}) AS nn_${c}`);
    if (isNumeric(colTypes[c])) {
      sel.push(`SUM(${c}) AS sum_${c}`);
      sel.push(`MIN(${c}) AS min_${c}`);
      sel.push(`MAX(${c}) AS max_${c}`);
    }
  }
  let sql = `SELECT ${sel.join(', ')} FROM ${table}`;
  if (where) sql += ` WHERE ${where}`;
  return sql;
}

// Parse the single-row aggregate-gate result into a normalised shape:
//   { rowCount, columns: { col: { nonNull, sum?, min?, max? } } }
// Values are kept as strings where the driver returns strings (exact numerics),
// so the comparison is by canonical decimal, not float.
function parseGateRow(row, columns, colTypes = {}) {
  const lower = {};
  for (const k of Object.keys(row || {})) lower[k.toLowerCase()] = row[k];
  const get = (name) => lower[name.toLowerCase()];
  const isNumeric = (t) => /\b(NUMBER|DECIMAL|NUMERIC|INT|INTEGER|BIGINT|SMALLINT|TINYINT|FLOAT|REAL|DOUBLE|BINARY_FLOAT|BINARY_DOUBLE)\b/i.test(String(t || ''));
  const out = { rowCount: Number(get('row_count') ?? 0), columns: {} };
  for (const c of columns) {
    const col = { nonNull: Number(get('nn_' + c) ?? 0) };
    if (isNumeric(colTypes[c])) {
      col.sum = get('sum_' + c) ?? null;
      col.min = get('min_' + c) ?? null;
      col.max = get('max_' + c) ?? null;
    }
    out.columns[c] = col;
  }
  return out;
}

// Run the aggregate-gate on both sides via their connectors and compare. Returns
// { ok, rowCount:{source,target,match}, checks:[...] } — the SAME shape family as
// aggregate.compareAggregates so a caller can present it uniformly, but flagged
// advisory:true so it is never confused with the hashed aggregate.
//
// srcConn/tgtConn implement the connector contract (query()); src/tgt are
// { table, where? }. Numeric SUM/MIN/MAX compare by canonical decimal with an
// optional float tolerance for approximate types.
export async function pushdownAggregateGate({ srcConn, tgtConn, columns, colTypes = {}, source, target, atol = 1e-6, rtol = 1e-9 }) {
  const { canonicalDecimal, isApproxType } = await import('./canonical.js');

  async function runOne(conn, spec) {
    const sql = aggregateGateSQL(spec.table, columns, colTypes, spec.where || null);
    for await (const row of conn.query(sql)) return parseGateRow(row, columns, colTypes);
    return { rowCount: 0, columns: {} };
  }

  const s = await runOne(srcConn, source);
  const t = await runOne(tgtConn, target);

  const checks = [];
  const rowMatch = s.rowCount === t.rowCount;
  checks.push({
    check: 'row_count', column: null, verdict: rowMatch ? 'PASS' : 'FAIL',
    source: s.rowCount, target: t.rowCount,
    detail: rowMatch ? 'Row counts match (pushed down).' : `Row count differs by ${t.rowCount - s.rowCount} (pushed down).`,
  });

  for (const c of columns) {
    const sc = s.columns[c] || {};
    const tc = t.columns[c] || {};
    if (sc.nonNull !== tc.nonNull) {
      checks.push({ check: 'non_null_count', column: c, verdict: 'FAIL', source: sc.nonNull, target: tc.nonNull, detail: `Non-null count differs by ${tc.nonNull - sc.nonNull} (pushed down).` });
    }
    if ('sum' in sc) {
      if (isApproxType(colTypes[c])) {
        const a = Number(sc.sum ?? 0); const b = Number(tc.sum ?? 0);
        const within = Math.abs(a - b) <= atol + rtol * Math.abs(b);
        if (!within) checks.push({ check: 'sum_tol', column: c, verdict: 'FAIL', source: sc.sum, target: tc.sum, detail: 'Approx-numeric SUM differs beyond tolerance (pushed down).' });
      } else {
        const a = canonicalDecimal(String(sc.sum)); const b = canonicalDecimal(String(tc.sum));
        if (a !== b) checks.push({ check: 'sum', column: c, verdict: 'FAIL', source: sc.sum, target: tc.sum, detail: 'Exact-numeric SUM differs (pushed down).' });
        const amin = canonicalDecimal(String(sc.min)); const bmin = canonicalDecimal(String(tc.min));
        const amax = canonicalDecimal(String(sc.max)); const bmax = canonicalDecimal(String(tc.max));
        if (amin !== bmin || amax !== bmax) checks.push({ check: 'min_max', column: c, verdict: 'FAIL', source: [sc.min, sc.max], target: [tc.min, tc.max], detail: 'MIN/MAX differs (pushed down).' });
      }
    }
  }

  const ok = checks.every((k) => k.verdict === 'PASS' || k.verdict === 'WARN');
  return { advisory: true, ok, rowCount: { source: s.rowCount, target: t.rowCount, match: rowMatch }, checks };
}

// Thin COUNT(*) pushdown used to seed the deterministic sample plan. Prefers the
// connector's own count(); falls back to a COUNT(*) query if absent.
export async function countPushdown(conn, table, where = null) {
  if (typeof conn.count === 'function') return conn.count(table, where);
  const sql = `SELECT COUNT(*) AS n FROM ${table}` + (where ? ` WHERE ${where}` : '');
  for await (const row of conn.query(sql)) return Number(row.n ?? row.N ?? 0);
  return 0;
}

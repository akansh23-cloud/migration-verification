// connectors/odbc.js
// The GENERIC connector — and the main answer to "how do we support more legacy
// tools without writing N drivers". Anything with an ODBC driver becomes
// reconcilable through this one adapter: Sybase ASE / SAP IQ, Informix,
// Teradata, Netezza/PureData, Greenplum, Vertica, HANA, Progress, MySQL/MariaDB,
// PostgreSQL, Oracle, SQL Server, Db2 — you name the DSN or connection string,
// the engine streams it exactly like a CSV.
//
// Contract is identical to every native connector:
//     { query(sqlText) -> AsyncIterable<row>, count(), close() }
// `odbc` is an OPTIONAL dependency, lazily imported (`npm install odbc`, plus
// the platform's unixODBC/iODBC driver manager and the vendor ODBC driver).
//
// Streaming uses ODBC server-side cursors (cursor:true) and yields each fetched
// batch row-by-row, so memory stays bounded on large tables.
//
// DETERMINISM / ORDER:
//   ODBC does not normalise collation for you — ordering is whatever the
//   underlying engine does. Two patterns:
//     (a) Pin a binary collation per engine before the run. Examples you can
//         pass as `sessionSql` (run once on connect):
//           Teradata : "SET SESSION COLLATION ASCII"
//           Sybase   : (set at server/db; or use clientSort)
//           Informix : DB_LOCALE/CLIENT_LOCALE with a binary collation
//     (b) When you cannot guarantee binary order, set the table-pair side to
//         { clientSort: true } and the rows are sorted client-side in canonical
//         order — correct for any engine, at the cost of holding the side in
//         memory. This is the safe default for an unknown legacy engine.
//
// Integration point, not a unit-verified path (it needs a live DSN). The
// clientSort path IS covered (see apps/api/test).

import { makeRowTransform } from './util.js';

export async function createOdbcConnector(config = {}) {
  let odbc;
  try {
    const mod = await import('odbc');
    odbc = mod.default || mod;
  } catch (err) {
    throw new Error(
      "odbc is not installed. It is an optional dependency; run `npm install odbc` (and install a driver manager + vendor ODBC driver) to reconcile against an ODBC source. (" + err.message + ')'
    );
  }

  const {
    lowerCaseColumns = true,
    rowTransform = null,
    connectionString = null,   // "DSN=legacy;UID=…;PWD=…"  or a full DRIVER=… string
    dsn = null,                // shorthand: turned into "DSN=<dsn>"
    fetchSize = 2000,
    sessionSql = null,         // string | string[] run once after connect (e.g. SET SESSION COLLATION ASCII)
    ...rest
  } = config;

  const connStr = connectionString
    || (dsn ? `DSN=${dsn}` : null)
    || Object.entries(rest).map(([k, v]) => `${k}=${v}`).join(';');
  if (!connStr) throw new Error('odbc connector requires connectionString, dsn, or connection fields.');

  const transform = makeRowTransform({ lowerCaseColumns, rowTransform });
  const connection = await odbc.connect(connStr);

  for (const stmt of [].concat(sessionSql || [])) {
    if (stmt) { try { await connection.query(stmt); } catch { /* best-effort session pinning */ } }
  }

  return {
    async *query(sqlText) {
      const cursor = await connection.query(sqlText, [], { cursor: true, fetchSize });
      try {
        // cursor.fetch() returns the next batch; empty array / noData => exhausted.
        for (let batch = await cursor.fetch(); batch && batch.length; batch = await cursor.fetch()) {
          for (const row of batch) yield transform(row);
          if (cursor.noData) break;
        }
      } finally {
        try { await cursor.close(); } catch { /* ignore */ }
      }
    },

    async count(table, where) {
      const rows = await connection.query(`SELECT COUNT(*) AS N FROM ${table}` + (where ? ` WHERE ${where}` : ''));
      const row = (rows && rows[0]) || {};
      return Number(row.n ?? row.N ?? 0);
    },

    async close() {
      try { await connection.close(); } catch { /* ignore */ }
    },
  };
}

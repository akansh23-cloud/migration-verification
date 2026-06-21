// connectors/mssql.js
// A connector for live Microsoft SQL Server / Azure SQL (incl. legacy on-prem
// instances). Same contract as every other connector —
//     { query(sqlText) -> AsyncIterable<row>, count(table, where), close() }
// `mssql` (which wraps `tedious`) is an OPTIONAL dependency, lazily imported, so
// the engine and tests stay dependency-free; install it only to reconcile
// against SQL Server (`npm install mssql`).
//
// Rows are fetched NON-STREAMING: each query awaits the full recordset and the
// connector yields its rows. This deliberately trades the old streaming bridge's
// constant-memory property for robustness. The event-based bridge (request
// 'row'/'error'/'done' wired to an async iterator) could leave a promise
// unsettled if those events arrived in an order it didn't anticipate, which
// surfaced as an unsettled top-level await that crashed the worker during a live
// SQL Server certification run. For very large tables prefer partitioning the
// table pair (or an aggregate pushdown); a clean, deterministic shutdown matters
// more here than peak memory.
//
// DETERMINISM / ORDER (important, SQL-Server-specific):
//   The engine needs text keys in BINARY/codepoint order. SQL Server orders
//   text by the COLUMN's collation, and the common defaults
//   (SQL_Latin1_General_CP1_CI_AS, Latin1_General_CI_AS, ...) are
//   case-/accent-INSENSITIVE — their `ORDER BY` will NOT match the engine and
//   will create phantom diffs. SQL Server has no session-level binary sort, so
//   you have two correct options:
//     (a) ensure the key column(s) use a binary collation (…_BIN2), OR
//     (b) set the table-pair side to { clientSort: true } so the rows are
//         sorted client-side in canonical order (works for ANY collation; costs
//         memory). This is the safe default for SQL Server unless you control
//         the collation.
//
// Written to the documented `mssql` API; NOT exercised by the unit suite (needs
// a live instance). The clientSort path IS covered (see apps/api/test).

import { makeRowTransform } from './util.js';

export async function createMssqlConnector(config = {}) {
  let sql;
  try {
    const mod = await import('mssql');
    sql = mod.default || mod;
  } catch (err) {
    throw new Error(
      "mssql is not installed. It is an optional dependency; run `npm install mssql` to reconcile against SQL Server. (" + err.message + ')'
    );
  }

  const {
    lowerCaseColumns = true,
    rowTransform = null,
    options: optionsOverride = {},
    ...rest                 // { server, database, user, password, port, connectionTimeout, requestTimeout, ... }
  } = config;

  const transform = makeRowTransform({ lowerCaseColumns, rowTransform });

  // Safe defaults for on-prem / self-signed instances. Every value stays
  // overridable: caller top-level keys win over the timeout defaults, and a
  // caller `options` object is merged over the encrypt/trust defaults.
  const poolConfig = {
    connectionTimeout: 15000,
    requestTimeout: 30000,
    ...rest,
    options: {
      encrypt: false,
      trustServerCertificate: true,
      ...optionsOverride,
    },
  };

  const pool = await new sql.ConnectionPool(poolConfig).connect();

  return {
    async *query(sqlText) {
      const result = await pool.request().query(sqlText);
      const rows = result?.recordset || [];
      for (const row of rows) yield transform(row);
    },

    async count(table, where) {
      const result = await pool.request().query(
        `SELECT COUNT(*) AS n FROM ${table}` + (where ? ` WHERE ${where}` : '')
      );
      const row = result?.recordset?.[0] || {};
      return Number(row.n ?? row.N ?? 0);
    },

    async close() {
      try { await pool.close(); } catch { /* ignore */ }
    },
  };
}

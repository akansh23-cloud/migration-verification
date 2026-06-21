// connectors/mssql.js
// A connector for live Microsoft SQL Server / Azure SQL (incl. legacy on-prem
// instances). Same contract as every other connector —
//     { query(sqlText) -> AsyncIterable<row>, count(), close() }
// `mssql` (which wraps `tedious`) is an OPTIONAL dependency, lazily imported, so
// the engine and tests stay dependency-free; install it only to reconcile
// against SQL Server (`npm install mssql`).
//
// Rows are pulled with request streaming (request.stream = true) and bridged to
// an async iterator with a high-water mark that pauses/resumes the request, so
// the merge-join keeps its constant-memory property on large tables.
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

// Bridge an EventEmitter Request (stream mode) to a back-pressured async
// iterator. Pauses the request when the buffer is full; resumes when drained.
async function* streamRequest(request, sqlText, transform, highWater) {
  const queue = [];
  let resolveNext = null;
  let done = false;
  let error = null;
  let paused = false;

  const wake = () => { if (resolveNext) { const f = resolveNext; resolveNext = null; f(); } };

  request.on('row', (row) => {
    queue.push(transform(row));
    if (!paused && queue.length >= highWater) { paused = true; try { request.pause(); } catch { /* ignore */ } }
    wake();
  });
  request.on('error', (err) => { error = err; wake(); });
  request.on('done', () => { done = true; wake(); });

  request.query(sqlText);

  while (true) {
    if (error) throw error;
    if (queue.length) {
      yield queue.shift();
      if (paused && queue.length < Math.ceil(highWater / 2)) { paused = false; try { request.resume(); } catch { /* ignore */ } }
      continue;
    }
    if (done) return;
    await new Promise((res) => { resolveNext = res; });
  }
}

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
    fetchHighWater = 5000,
    ...poolConfig            // { server, database, user, password, port, options:{ encrypt, trustServerCertificate }, ... }
  } = config;

  const transform = makeRowTransform({ lowerCaseColumns, rowTransform });
  const pool = await new sql.ConnectionPool(poolConfig).connect();

  return {
    async *query(sqlText) {
      const request = pool.request();
      yield* streamRequest(request, sqlText, transform, fetchHighWater);
    },

    async count(table, where) {
      const r = await pool.request().query(`SELECT COUNT(*) AS n FROM ${table}` + (where ? ` WHERE ${where}` : ''));
      const row = r?.recordset?.[0] || {};
      return Number(row.n ?? row.N ?? 0);
    },

    async close() {
      try { await pool.close(); } catch { /* ignore */ }
    },
  };
}

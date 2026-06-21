// connectors/postgres.js
// A connector for live PostgreSQL — and, because Amazon Redshift speaks the
// PostgreSQL wire protocol, for Redshift too (point it at the Redshift endpoint;
// `createRedshiftConnector` is a thin alias with Redshift-friendly defaults).
// Same contract as every other connector:
//     { query(sqlText) -> AsyncIterable<row>, count(), close() }
// so reconcile.js / mergeJoinReconcile do not know or care which engine is
// behind it. `pg` (and `pg-cursor` for true server-side streaming) are OPTIONAL
// dependencies, lazily imported, so the engine and tests stay dependency-free;
// install them only to reconcile against Postgres/Redshift
// (`npm run drivers postgres`).
//
// Rows are pulled through a server-side CURSOR in bounded batches (pg-cursor),
// so the streaming merge-join keeps its constant-memory property on large
// tables rather than buffering the whole result set in the client. If pg-cursor
// is not installed we fall back to a single buffered query (correct, but holds
// the result in memory) and say so.
//
// DETERMINISM / ORDER (read this):
//   The streaming merge-join needs text keys in BINARY/codepoint order. A
//   Postgres database initialised in a non-C locale orders text by that
//   locale's collation, which will NOT match the engine and would create
//   phantom missing/extra rows. Two correct options:
//     (a) the key column(s) use `COLLATE "C"` (binary) — sqlSource's ORDER BY is
//         otherwise unqualified; set the column/database collation to C, or
//     (b) set the table-pair side to { clientSort: true } so rows are sorted
//         client-side in canonical order (works for any collation; costs memory).
//   Redshift has no per-column collation control the same way; clientSort is the
//   safe default there unless the data is known to be ASCII in the key.
//
// PRECISION: node-postgres returns NUMERIC/DECIMAL as a string by default to
//   preserve precision beyond an IEEE double — exactly what the canonicaliser
//   wants for exact numerics. We do not override that.

import { makeRowTransform } from './util.js';

async function loadPg() {
  try {
    const mod = await import('pg');
    return mod.default || mod;
  } catch (err) {
    throw new Error(
      "pg is not installed. It is an optional dependency; run `npm run drivers postgres` " +
      '(installs pg + pg-cursor) to reconcile against PostgreSQL or Redshift. (' + err.message + ')'
    );
  }
}

async function loadCursor() {
  try {
    const mod = await import('pg-cursor');
    return mod.default || mod;
  } catch {
    return null; // optional: fall back to buffered query
  }
}

export async function createPostgresConnector(config = {}) {
  const pg = await loadPg();
  const Cursor = await loadCursor();

  const {
    lowerCaseColumns = true,
    rowTransform = null,
    fetchBatchRows = 5000,
    ...clientConfig // { host, port, user, password, database, ssl, connectionString, ... }
  } = config;

  const transform = makeRowTransform({ lowerCaseColumns, rowTransform });
  const client = new pg.Client(clientConfig);
  await client.connect();

  return {
    async *query(sqlText) {
      if (Cursor) {
        const cursor = client.query(new Cursor(sqlText));
        try {
          const read = (n) => new Promise((resolve, reject) => {
            cursor.read(n, (err, rows) => (err ? reject(err) : resolve(rows)));
          });
          let batch = await read(fetchBatchRows);
          while (batch.length) {
            for (const row of batch) yield transform(row);
            batch = await read(fetchBatchRows);
          }
        } finally {
          await new Promise((resolve) => cursor.close(() => resolve()));
        }
      } else {
        // No pg-cursor: one buffered round-trip. Correct, but not constant-memory;
        // install pg-cursor for streaming on large tables.
        const res = await client.query(sqlText);
        for (const row of res.rows) yield transform(row);
      }
    },

    async count(table, where) {
      const res = await client.query(`SELECT COUNT(*) AS n FROM ${table}` + (where ? ` WHERE ${where}` : ''));
      const row = (res.rows && res.rows[0]) || {};
      return Number(row.n ?? row.N ?? 0);
    },

    async close() {
      try { await client.end(); } catch { /* ignore */ }
    },
  };
}

// Redshift speaks the Postgres wire protocol; this is the same connector with a
// name that documents intent (and lets the registry/UI list it separately).
export async function createRedshiftConnector(config = {}) {
  return createPostgresConnector(config);
}

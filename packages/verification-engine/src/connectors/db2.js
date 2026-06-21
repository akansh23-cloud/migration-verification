// connectors/db2.js
// A connector for live IBM Db2 — LUW and, via Db2 Connect, Db2 for z/OS (the
// classic mainframe core-banking store). Same contract as every other
// connector — { query(sqlText) -> AsyncIterable<row>, count(), close() }.
// `ibm_db` is an OPTIONAL dependency, lazily imported, so the engine and tests
// stay dependency-free; install it only to reconcile against Db2
// (`npm install ibm_db`; on z/OS you connect through a Db2 Connect gateway).
//
// Rows are pulled one at a time from an open result handle (fetch loop), so the
// merge-join keeps constant memory rather than materialising the result.
//
// DETERMINISM / ORDER (important, Db2/z-OS-specific):
//   The engine needs text keys in BINARY/codepoint order. Db2 ordering follows
//   the DATABASE collation, set at CREATE DATABASE (COLLATE) — it is NOT a
//   session knob. On z/OS, EBCDIC sort order differs from ASCII/codepoint for
//   letters and digits, so a server-side `ORDER BY <textkey>` will generally
//   NOT match the engine. Correct options:
//     (a) the database/key column uses an IDENTITY (binary) collation, OR
//     (b) set the table-pair side to { clientSort: true } so rows are sorted
//         client-side in canonical order. For z/OS sources, (b) is the safe
//         default.
//
// Written to the documented `ibm_db` API; NOT exercised by the unit suite (needs
// a live database). The clientSort path IS covered (see apps/api/test).

import { makeRowTransform } from './util.js';

// ibm_db's fetch surfaces end-of-rows differently across versions: sometimes a
// falsy row, sometimes an Error whose message says "no data". Normalise both.
function isEndOfData(err) {
  const m = (err && (err.message || String(err))) || '';
  return /no data|sql_no_data|fetch.*(end|complete)/i.test(m);
}

export async function createDb2Connector(config = {}) {
  let ibmdb;
  try {
    const mod = await import('ibm_db');
    ibmdb = mod.default || mod;
  } catch (err) {
    throw new Error(
      "ibm_db is not installed. It is an optional dependency; run `npm install ibm_db` to reconcile against Db2. (" + err.message + ')'
    );
  }

  const {
    lowerCaseColumns = true,
    rowTransform = null,
    connectionString = null,   // "DATABASE=…;HOSTNAME=…;PORT=…;UID=…;PWD=…;PROTOCOL=TCPIP;"
    ...rest
  } = config;

  const connStr = connectionString || Object.entries(rest)
    .map(([k, v]) => `${k.toUpperCase()}=${v}`).join(';') + ';';

  const transform = makeRowTransform({ lowerCaseColumns, rowTransform });
  const conn = await new Promise((resolve, reject) =>
    ibmdb.open(connStr, (err, c) => (err ? reject(err) : resolve(c))));

  const openResult = (sqlText) => new Promise((resolve, reject) =>
    conn.queryResult(sqlText, (err, result) => (err ? reject(err) : resolve(result))));

  const fetchOne = (result) => new Promise((resolve, reject) =>
    result.fetch((err, row) => {
      if (err) return isEndOfData(err) ? resolve(null) : reject(err);
      resolve(row || null);
    }));

  return {
    async *query(sqlText) {
      const result = await openResult(sqlText);
      try {
        for (let row = await fetchOne(result); row; row = await fetchOne(result)) {
          yield transform(row);
        }
      } finally {
        try { result.closeSync ? result.closeSync() : result.close?.(() => {}); } catch { /* ignore */ }
      }
    },

    async count(table, where) {
      const sql = `SELECT COUNT(*) AS N FROM ${table}` + (where ? ` WHERE ${where}` : '');
      for await (const row of this.query(sql)) return Number(row.n ?? row.N);
      return 0;
    },

    async close() {
      await new Promise((resolve) => { try { conn.close(() => resolve()); } catch { resolve(); } });
    },
  };
}

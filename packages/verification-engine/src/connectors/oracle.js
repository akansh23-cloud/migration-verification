// connectors/oracle.js
// A connector for live Oracle Database (incl. legacy core-banking schemas on
// 11g/12c/19c). Same contract as every other connector —
//     { query(sqlText) -> AsyncIterable<row>, count(), close() }
// so reconcile.js / mergeJoinReconcile do not know or care which engine is
// behind it. `oracledb` is an OPTIONAL dependency, lazily imported, so the
// engine and tests stay dependency-free; install it only to reconcile against
// Oracle (`npm install oracledb`, plus an Instant Client unless you use the
// thin driver in node-oracledb >= 6).
//
// DETERMINISM / ORDER (read this):
//   The streaming merge-join requires rows in the engine's key order — numeric
//   keys numerically, text keys under a BINARY/codepoint collation (keyorder.js).
//   Oracle's default NLS_SORT can be linguistic (e.g. on a localized DB), which
//   would make `ORDER BY <textkey>` disagree with the engine and silently
//   produce phantom missing/extra rows. We therefore pin the SESSION to binary
//   on connect:  ALTER SESSION SET NLS_SORT=BINARY NLS_COMP=BINARY.
//   After that, the plain `ORDER BY` emitted by sqlSource is correct. If you
//   cannot pin the session (locked-down DB), set the table-pair side to
//   { clientSort: true } so the row stream is sorted client-side instead.
//
// PRECISION: Oracle NUMBER can exceed an IEEE double. We fetch NUMBER as string
//   so exact numerics survive; the canonicaliser already accepts string-or-
//   number for exact-decimal columns.
//
// Like the Snowflake/Databricks adapters, this is written to the documented
// node-oracledb API but is NOT exercised by the unit suite (it needs a live DB).
// The collation-safe clientSort path IS covered (see apps/api/test).

import { makeRowTransform } from './util.js';

export async function createOracleConnector(config = {}) {
  let oracledb;
  try {
    const mod = await import('oracledb');
    oracledb = mod.default || mod;
  } catch (err) {
    throw new Error(
      "oracledb is not installed. It is an optional dependency; run `npm install oracledb` to reconcile against Oracle. (" + err.message + ')'
    );
  }

  const {
    lowerCaseColumns = true,
    rowTransform = null,
    fetchArraySize = 1000,
    binarySession = true,        // pin NLS_SORT/NLS_COMP=BINARY so ORDER BY matches the engine
    ...connectOptions            // user, password, connectString (host:port/service), wallet, etc.
  } = config;

  // Preserve exact NUMBER precision by returning it as a string.
  oracledb.fetchAsString = [oracledb.NUMBER];

  const transform = makeRowTransform({ lowerCaseColumns, rowTransform });
  const connection = await oracledb.getConnection(connectOptions);

  if (binarySession) {
    try { await connection.execute('ALTER SESSION SET NLS_SORT=BINARY NLS_COMP=BINARY'); }
    catch { /* some editions disallow; fall back to clientSort on the table-pair */ }
  }

  return {
    async *query(sqlText) {
      const stream = connection.queryStream(sqlText, [], {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
        fetchArraySize,
      });
      for await (const row of stream) yield transform(row);
    },

    async count(table, where) {
      const sql = `SELECT COUNT(*) AS N FROM ${table}` + (where ? ` WHERE ${where}` : '');
      for await (const row of this.query(sql)) return Number(row.n ?? row.N);
      return 0;
    },

    async close() {
      try { await connection.close(); } catch { /* ignore */ }
    },
  };
}

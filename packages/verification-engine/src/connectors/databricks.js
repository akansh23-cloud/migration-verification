// connectors/databricks.js
// A connector for live Databricks SQL (warehouses or clusters), the other
// migration target the assessment agent plans for. Same contract as every other
// connector — { query(sqlText) -> AsyncIterable<row>, count(), close() } — so
// reconcile.js / mergeJoinReconcile do not know or care which warehouse is
// behind it. @databricks/sql is an OPTIONAL dependency, lazily imported, so the
// engine and tests stay dependency-free; install it only to reconcile against
// Databricks.
//
// Rows are pulled in bounded chunks (fetchChunk) and yielded one at a time, so
// the streaming merge-join keeps its constant-memory property on large tables
// rather than materialising the whole result.
//
// Notes worth stating plainly:
//   * Spark's default string ordering is binary/UTF-8 codepoint, which matches
//     keyorder.js, so `ORDER BY <key>` from sqlSource needs no special
//     collation. Numeric keys order numerically.
//   * The driver may return DECIMAL as a string to preserve precision; the
//     canonicaliser handles string or number for exact numerics either way.
//   * Like the Snowflake adapter, this is written to the documented
//     @databricks/sql API but is NOT exercised by the test suite (it needs a
//     live workspace). Treat it as the integration point, not a verified unit.

import { makeRowTransform } from './util.js';

export async function createDatabricksConnector(config = {}) {
  let DBSQLClient;
  try {
    const mod = await import('@databricks/sql');
    DBSQLClient = (mod.default && mod.default.DBSQLClient) || mod.DBSQLClient;
    if (!DBSQLClient) throw new Error('DBSQLClient export not found');
  } catch (err) {
    throw new Error(
      "@databricks/sql is not installed. It is an optional dependency; run `npm install @databricks/sql` to reconcile against Databricks. (" + err.message + ')'
    );
  }

  const {
    lowerCaseColumns = true,
    rowTransform = null,
    fetchMaxRows = 10000,
    ...connectOptions // host, path, token (PAT) or OAuth options
  } = config;

  const transform = makeRowTransform({ lowerCaseColumns, rowTransform });

  const client = new DBSQLClient();
  await client.connect(connectOptions);

  let session = null;
  async function ensureSession() {
    if (!session) session = await client.openSession();
    return session;
  }

  return {
    async *query(sqlText) {
      const s = await ensureSession();
      const operation = await s.executeStatement(sqlText, { runAsync: true });
      try {
        let chunk = await operation.fetchChunk({ maxRows: fetchMaxRows });
        while (chunk && chunk.length) {
          for (const row of chunk) yield transform(row);
          if (!(await operation.hasMoreRows())) break;
          chunk = await operation.fetchChunk({ maxRows: fetchMaxRows });
        }
      } finally {
        await operation.close();
      }
    },

    async count(table, where) {
      const sql = `SELECT COUNT(*) AS n FROM ${table}` + (where ? ` WHERE ${where}` : '');
      for await (const row of this.query(sql)) {
        return Number(row.n ?? row.N);
      }
      return 0;
    },

    async close() {
      try { if (session) await session.close(); }
      finally { await client.close(); }
    },
  };
}

// connectors/snowflake.js
// A connector for live Snowflake tables. This is the ONLY Snowflake-specific
// code in the package, and it is loaded lazily: snowflake-sdk is an OPTIONAL
// dependency, so importing the engine, running the file-based path, or running
// the tests never requires the driver to be installed. You pay for it only when
// you actually reconcile against Snowflake.
//
// It implements the connector contract sqlSource expects:
//     { query(sqlText) -> AsyncIterable<row>, close() }
// using the driver's streaming result set (a Node object-mode Readable, which
// is async-iterable), so rows are pulled lazily and never fully buffered — the
// property the streaming merge-join depends on for billion-row tables.
//
// Caveats worth stating plainly:
//   * Snowflake returns column names UPPERCASED unless they were created quoted.
//     Pass { lowerCaseColumns: true } (default) to fold them so they match the
//     column names you give the harness, or supply { rowTransform }.
//   * COUNT(*) for the sample plan is a separate cheap call (count()).
//   * This module is written to the documented snowflake-sdk API but, unlike the
//     rest of the package, is not exercised by the test suite (it needs live
//     credentials). Treat it as the integration point, not a verified unit.

import { makeRowTransform } from './util.js';

export async function createSnowflakeConnector(config = {}) {
  let sdk;
  try {
    const mod = await import('snowflake-sdk');
    sdk = mod.default || mod;
  } catch (err) {
    throw new Error(
      "snowflake-sdk is not installed. It is an optional dependency; run `npm install snowflake-sdk` to reconcile against Snowflake. (" + err.message + ')'
    );
  }

  const {
    lowerCaseColumns = true,
    rowTransform = null,
    ...connOpts
  } = config;

  const connection = sdk.createConnection(connOpts);
  await new Promise((resolve, reject) => {
    connection.connect((err, conn) => (err ? reject(err) : resolve(conn)));
  });

  const transform = makeRowTransform({ lowerCaseColumns, rowTransform });

  return {
    // Stream rows for a query as an async iterable of plain row objects.
    async *query(sqlText) {
      const statement = connection.execute({ sqlText, streamResult: true });
      const stream = statement.streamRows();
      for await (const row of stream) {
        yield transform(row);
      }
    },

    // Cheap row count for the sample plan.
    async count(table, where) {
      const sql = `SELECT COUNT(*) AS N FROM ${table}` + (where ? ` WHERE ${where}` : '');
      for await (const row of this.query(sql)) {
        return Number(row.n ?? row.N);
      }
      return 0;
    },

    async close() {
      await new Promise((resolve) => {
        try { connection.destroy(() => resolve()); } catch { resolve(); }
      });
    },
  };
}

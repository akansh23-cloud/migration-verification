// connectors/bigquery.js
// A connector for live Google BigQuery. Same contract as every other connector:
//     { query(sqlText) -> AsyncIterable<row>, count(), close() }
// so reconcile.js / mergeJoinReconcile do not know or care which engine is
// behind it. `@google-cloud/bigquery` is an OPTIONAL dependency, lazily
// imported, so the engine and tests stay dependency-free; install it only to
// reconcile against BigQuery (`npm run drivers bigquery`).
//
// Rows stream from the job's result set via createQueryStream() (an object-mode
// Readable, async-iterable), so the merge-join keeps constant memory on large
// tables rather than materialising the whole result.
//
// DETERMINISM / ORDER:
//   BigQuery's ORDER BY on STRING columns is by Unicode code point (binary),
//   which matches keyorder.js — so the unqualified `ORDER BY <key>` sqlSource
//   emits is correct for text keys without a collation clause; numeric keys
//   order numerically. (If a column uses a case-insensitive collation, set the
//   table-pair side to { clientSort: true }.)
//
// IDENTIFIERS: BigQuery standard-SQL identifiers are quoted with backticks and
//   table names are `project.dataset.table`. Pass the fully-qualified, correctly
//   backticked table to the table-pair; this connector does not rewrite SQL.
//
// PRECISION: BigQuery NUMERIC/BIGNUMERIC arrive via the client as BigQuery
//   "Big" wrapper objects or strings; we stringify them so the canonicaliser
//   sees an exact decimal string. FLOAT64 stays a JS number and is tolerance-
//   compared, never byte-hashed.

import { makeRowTransform } from './util.js';

// BigQuery wraps some numeric types in objects exposing toString() / .value.
// Normalise those to a primitive the canonicaliser understands, leaving plain
// primitives untouched. (Deterministic: a pure value mapping, no model.)
function normalizeCell(v) {
  if (v == null) return v;
  if (typeof v === 'object') {
    // BigQueryDate/Timestamp/Datetime/Numeric expose .value; Big.js exposes toString
    if (typeof v.value === 'string') return v.value;
    if (typeof v.toString === 'function' && v.constructor && v.constructor.name !== 'Object') {
      return v.toString();
    }
  }
  return v;
}

export async function createBigQueryConnector(config = {}) {
  let BigQuery;
  try {
    const mod = await import('@google-cloud/bigquery');
    BigQuery = mod.BigQuery || (mod.default && mod.default.BigQuery);
    if (!BigQuery) throw new Error('BigQuery export not found');
  } catch (err) {
    throw new Error(
      "@google-cloud/bigquery is not installed. It is an optional dependency; run " +
      '`npm run drivers bigquery` to reconcile against BigQuery. (' + err.message + ')'
    );
  }

  const {
    lowerCaseColumns = true,
    rowTransform = null,
    location = undefined,
    ...clientOptions // { projectId, keyFilename, credentials, ... }
  } = config;

  const baseTransform = makeRowTransform({ lowerCaseColumns, rowTransform });
  const transform = (row) => {
    const out = {};
    for (const k of Object.keys(row)) out[k] = normalizeCell(row[k]);
    return baseTransform(out);
  };

  const client = new BigQuery(clientOptions);

  return {
    async *query(sqlText) {
      const [job] = await client.createQueryJob({ query: sqlText, location });
      const stream = job.getQueryResultsStream();
      for await (const row of stream) yield transform(row);
    },

    async count(table, where) {
      const sql = `SELECT COUNT(*) AS n FROM ${table}` + (where ? ` WHERE ${where}` : '');
      const [job] = await client.createQueryJob({ query: sql, location });
      const [rows] = await job.getQueryResults();
      const row = (rows && rows[0]) || {};
      return Number(row.n ?? row.N ?? 0);
    },

    async close() { /* BigQuery client is stateless/HTTP; nothing to release */ },
  };
}

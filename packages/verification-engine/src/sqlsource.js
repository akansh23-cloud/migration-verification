// sqlsource.js
// A RowSource backed by a SQL query, for reconciling live tables. It is the
// production form of the connector seam: the engine still only sees columns()
// and an (async) rows(), so reconcile.js / mergeJoinReconcile do not change.
//
// A "connector" is the only database-specific object, and its surface is tiny:
//   { query(sqlText): AsyncIterable<row> | Iterable<row>, close?(): Promise }
// where each row is a plain object keyed by column name. connectors/snowflake.js
// implements it against snowflake-sdk; any driver can be wrapped the same way.
//
// sqlSource builds a deterministic, sorted SELECT so it can feed the streaming
// merge-join:  SELECT <cols> FROM <table> [WHERE <predicate>] ORDER BY <key>.
// The ORDER BY comes from keyorder.js so the database order matches the engine's
// key order. An optional sample predicate (from sampling.js) can be pushed down
// so the database only returns the sampled rows for huge tables.

import { orderBySQL } from './keyorder.js';

function buildSql({ columns, table, key, where, sampleExpr, ordered = true }) {
  const cols = columns && columns.length ? columns.join(', ') : '*';
  let sql = `SELECT ${cols} FROM ${table}`;
  const preds = [];
  if (where) preds.push(`(${where})`);
  if (sampleExpr) preds.push(`(${sampleExpr})`);
  if (preds.length) sql += ` WHERE ${preds.join(' AND ')}`;
  if (ordered && key && key.length) sql += ` ${orderBySQL(key).clause}`;
  return sql;
}

// connector : { query(sqlText) -> (async)iterable<row> }
// spec      : { table, columns, key, where?, sampleExpr?, ordered?, name? }
export function sqlSource(connector, spec) {
  const { table, columns, key, where, sampleExpr, ordered = true } = spec;
  if (!connector || typeof connector.query !== 'function') {
    throw new Error('sqlSource: connector must expose query(sqlText)');
  }
  if (!table) throw new Error('sqlSource: spec.table is required');
  const sqlText = buildSql({ columns, table, key, where, sampleExpr, ordered });
  return {
    name: spec.name || `sql:${table}`,
    sql() { return sqlText; },
    columns() { return columns ? columns.slice() : []; },
    rows() {
      // Return the connector's iterable directly; the engine consumes it with
      // `await it.next()`, which works for both async and sync iterables.
      return connector.query(sqlText);
    },
  };
}

// --- test / embedding stub --------------------------------------------------
// A connector that ignores SQL and yields a fixed array as an async stream.
// Lets the streaming path be exercised deterministically with no database.
export function arrayConnector(rows) {
  return {
    lastSql: null,
    async *query(sqlText) {
      this.lastSql = sqlText;
      for (const r of rows) {
        // yield on the microtask queue to behave like a real async cursor
        yield await Promise.resolve(r);
      }
    },
    async close() {},
  };
}

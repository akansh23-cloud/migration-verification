// connectors/lakehouse.js
// Connectors for lakehouse TABLE FORMATS — Apache Iceberg and Delta Lake.
//
// A table format is not a database you connect to; it is an open layout of
// Parquet + metadata in object storage, read THROUGH a query engine. So the
// thin adapter here speaks to a query engine that exposes the lakehouse catalog
// over SQL. The default engine is **Trino** (which has first-class Iceberg and
// Delta connectors), via the optional `trino-client` driver; the same engine
// surface — { query, count, close } — means reconcile.js / mergeJoinReconcile do
// not change. `createIcebergConnector` and `createDeltaConnector` are thin
// aliases that default the Trino catalog to an iceberg / delta catalog name.
//
// You already reach Iceberg and Delta through the SHIPPED connectors when they
// live behind those engines:
//   * Databricks Unity Catalog (Delta + Iceberg)  -> the `databricks` connector
//   * Snowflake-managed/External Iceberg tables    -> the `snowflake` connector
//   * Athena / Trino / Presto / Dremio over either -> the `odbc` connector (DSN)
// This connector is the open-engine path that needs no ODBC driver manager: a
// pure-Node Trino client. Install it only to reconcile a lakehouse table this
// way (`npm run drivers lakehouse`).
//
// DETERMINISM / ORDER:
//   Trino orders VARCHAR by Unicode code point (binary), matching keyorder.js,
//   so the unqualified `ORDER BY <key>` from sqlSource is correct for text keys;
//   numeric keys order numerically. If your catalog/engine applies a different
//   collation, set the table-pair side to { clientSort: true }.
//
// PRECISION: Trino DECIMAL arrives as a string through the client; FLOAT/REAL as
//   a number (tolerance-compared, never byte-hashed). Fully-qualified names are
//   `catalog.schema.table`; pass them through unchanged.

import { makeRowTransform } from './util.js';

async function createTrinoBacked(config, defaultCatalog) {
  let trino;
  try {
    const mod = await import('trino-client');
    trino = mod.Trino || (mod.default && mod.default.Trino) || mod.default || mod;
    if (!trino || typeof trino.create !== 'function') throw new Error('Trino client export not found');
  } catch (err) {
    throw new Error(
      "trino-client is not installed. It is an optional dependency; run `npm run drivers lakehouse` " +
      'to reconcile Iceberg/Delta tables through a Trino engine. (' + err.message + ')'
    );
  }

  const {
    lowerCaseColumns = true,
    rowTransform = null,
    server,                       // e.g. 'http://trino:8080'
    catalog = defaultCatalog,     // 'iceberg' | 'delta' (overridable)
    schema = undefined,
    auth = undefined,
    extraHeaders = undefined,
    ...rest
  } = config;

  const transform = makeRowTransform({ lowerCaseColumns, rowTransform });
  const client = trino.create({ server, catalog, schema, auth, extraHeaders, ...rest });

  // Trino returns paged results; each iterator item carries { columns, data }.
  // We map data rows to objects keyed by the column names from the first page.
  async function* run(sqlText) {
    const iter = await client.query(sqlText);
    let columns = null;
    for await (const page of iter) {
      if (page.error) throw new Error(`Trino query error: ${page.error.message || JSON.stringify(page.error)}`);
      if (!columns && Array.isArray(page.columns)) columns = page.columns.map((c) => c.name);
      const data = page.data || [];
      for (const tuple of data) {
        const row = {};
        if (columns) columns.forEach((name, i) => { row[name] = tuple[i]; });
        else tuple.forEach((v, i) => { row['c' + i] = v; });
        yield transform(row);
      }
    }
  }

  return {
    query(sqlText) { return run(sqlText); },
    async count(table, where) {
      const sql = `SELECT COUNT(*) AS n FROM ${table}` + (where ? ` WHERE ${where}` : '');
      for await (const row of run(sql)) return Number(row.n ?? row.N ?? 0);
      return 0;
    },
    async close() { /* HTTP client; nothing to release */ },
  };
}

export async function createIcebergConnector(config = {}) {
  return createTrinoBacked(config, config.catalog || 'iceberg');
}

export async function createDeltaConnector(config = {}) {
  return createTrinoBacked(config, config.catalog || 'delta');
}

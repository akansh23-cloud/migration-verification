// connectors.js
// The API-side connector factory: turns a resolved connection config into the
// engine's connector contract { query, count?, close }. It is injectable (the
// runner accepts a connectorFactory) so tests can substitute a fake warehouse
// with no live driver.
//
//   databricks            -> createDatabricksConnector   (lazy @databricks/sql)
//   oracle                -> createOracleConnector       (lazy oracledb)
//   sqlserver | mssql     -> createMssqlConnector        (lazy mssql/tedious)
//   db2                   -> createDb2Connector          (lazy ibm_db)
//   odbc                  -> createOdbcConnector         (lazy odbc)  [multiplier]
//   snowflake             -> createSnowflakeConnector     (lazy snowflake-sdk)
//
// Every driver is an OPTIONAL dependency loaded lazily inside its connector, so
// importing this module, running file-based reconciliations, and the whole test
// suite never require a database driver to be installed. You pay for a driver
// only when you actually run against that engine.
//
// Live runs are wired here behind the worker; the deterministic engine consumes
// the connector through sqlSource exactly as it consumes a CSV. Authorization,
// tenancy, and signing are unaffected — this only opens the outbound connection.

import {
  createDatabricksConnector,
  createOracleConnector,
  createMssqlConnector,
  createDb2Connector,
  createOdbcConnector,
  createSnowflakeConnector,
  createPostgresConnector,
  createRedshiftConnector,
  createBigQueryConnector,
  createIcebergConnector,
  createDeltaConnector,
} from '@map/verification-engine';

// type (lowercased) -> async factory(config) -> connector
const REGISTRY = {
  databricks: createDatabricksConnector,
  oracle: createOracleConnector,
  sqlserver: createMssqlConnector,
  mssql: createMssqlConnector, // alias
  db2: createDb2Connector,
  odbc: createOdbcConnector,
  snowflake: createSnowflakeConnector,
  postgres: createPostgresConnector,
  postgresql: createPostgresConnector, // alias
  redshift: createRedshiftConnector,
  bigquery: createBigQueryConnector,
  iceberg: createIcebergConnector,
  delta: createDeltaConnector,
};

export function hasConnector(type) {
  return Object.prototype.hasOwnProperty.call(REGISTRY, String(type || '').toLowerCase());
}

export async function buildConnector(type, config = {}) {
  const t = String(type || '').toLowerCase();
  const factory = REGISTRY[t];
  if (!factory) {
    const err = new Error(`No connector for type "${type}".`);
    err.code = 'BAD_TYPE';
    throw err;
  }
  return factory(config);
}

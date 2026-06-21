// @map/shared
// Small, dependency-free contracts shared across the API and the web app so the
// two agree on the vocabulary. Nothing here computes a verdict; these are just
// the enumerations and helpers both ends reference.

export const VERDICTS = Object.freeze(['PASS', 'WARN', 'FAIL', 'ERROR']);

export const RUN_STATUS = Object.freeze({
  PENDING: 'pending',
  RUNNING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
});

export const SEVERITIES = Object.freeze(['critical', 'high', 'medium', 'low', 'cosmetic']);

export const SEVERITY_RANK = Object.freeze({
  critical: 4, high: 3, medium: 2, low: 1, cosmetic: 0,
});

// Supported source/target connection types. csv + jsonl run locally and
// synchronously in the MVP. The live types open a real driver in the worker.
// `ready:true` means the API has a working factory wired for that type. ODBC is
// the multiplier: one driver reaches Sybase, Informix, Teradata, Netezza,
// Vertica, HANA, … via a DSN or connection string.
export const CONNECTION_TYPES = Object.freeze([
  { type: 'csv', label: 'CSV file', live: false, ready: true, requiresPath: true },
  { type: 'jsonl', label: 'JSONL file', live: false, ready: true, requiresPath: true },
  { type: 'databricks', label: 'Databricks (live)', live: true, ready: true, requiresPath: false },
  { type: 'snowflake', label: 'Snowflake (live)', live: true, ready: true, requiresPath: false },
  { type: 'oracle', label: 'Oracle (live)', live: true, ready: true, requiresPath: false },
  { type: 'sqlserver', label: 'SQL Server (live)', live: true, ready: true, requiresPath: false },
  { type: 'db2', label: 'IBM Db2 / Db2 z/OS (live)', live: true, ready: true, requiresPath: false },
  { type: 'odbc', label: 'ODBC — Sybase, Teradata, Informix, … (live)', live: true, ready: true, requiresPath: false },
  { type: 'postgres', label: 'PostgreSQL (live)', live: true, ready: true, requiresPath: false },
  { type: 'redshift', label: 'Amazon Redshift (live)', live: true, ready: true, requiresPath: false },
  { type: 'bigquery', label: 'Google BigQuery (live)', live: true, ready: true, requiresPath: false },
  { type: 'iceberg', label: 'Apache Iceberg — via Trino (live)', live: true, ready: true, requiresPath: false },
  { type: 'delta', label: 'Delta Lake — via Trino (live)', live: true, ready: true, requiresPath: false },
]);

export const LOCAL_FILE_TYPES = Object.freeze(['csv', 'jsonl']);
// `mssql` is accepted as an alias of `sqlserver`; `postgresql` of `postgres`.
export const LIVE_TYPES = Object.freeze([
  'snowflake', 'databricks', 'oracle', 'sqlserver', 'mssql', 'db2', 'odbc',
  'postgres', 'postgresql', 'redshift', 'bigquery', 'iceberg', 'delta',
]);

export function isLocalFileType(type) {
  return LOCAL_FILE_TYPES.includes(String(type || '').toLowerCase());
}
export function isLiveType(type) {
  return LIVE_TYPES.includes(String(type || '').toLowerCase());
}

// Engine choices exposed to the UI.
export const ENGINES = Object.freeze([
  { id: 'in-memory', label: 'In-memory (default)' },
  { id: 'streaming', label: 'Streaming merge-join' },
]);

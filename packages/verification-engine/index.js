// @map/verification-engine — public API
//
// The deterministic reconciliation engine, packaged. The engine itself
// (src/reconcile.js, src/mergejoin.js, src/diagnosis.js, ...) is UNCHANGED from
// the original verification-harness; this file only adds a clean programmatic
// surface around it so the API server and the CLI share one entry point.
//
// Primary entry:
//   runReconciliation({ source, target, keyColumns, rules, outputDir, runId, engine })
//
// returns:
//   { runId, verdict, sourceRowCount, targetRowCount, matchedRows,
//     mismatchedRows, missingRows, extraRows, aggregateFailures, findings,
//     reportHtmlPath, evidenceJsonPath, manifestPath, evidenceHash, rulesHash,
//     engineVersion, startedAt, completedAt, result }
//
// NO LANGUAGE MODEL IS IN THIS PATH. Verdict, counts, hashes, and evidence are
// produced entirely by deterministic code. A model may only ever phrase prose
// around this output — never modify a number, a hash, or a verdict.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildSource,
  optionsFromRules,
  runEngine,
  writeArtifacts,
} from './src/engine-run.js';
import { deriveFindings } from './src/findings.js';
import { evidenceHash, rulesHash, buildManifest, evidenceProjection } from './src/evidence.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Engine version travels into every manifest.
export const ENGINE_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

function isRowSource(x) {
  return x && typeof x.columns === 'function' && typeof x.rows === 'function';
}

function toSource(descriptorOrSource) {
  return isRowSource(descriptorOrSource) ? descriptorOrSource : buildSource(descriptorOrSource);
}

function aggregateFailureCount(result) {
  return (result?.aggregate?.checks || []).filter((c) => c.verdict === 'FAIL').length;
}

/**
 * Run a full reconciliation and write its evidence artifacts.
 *
 * @param {object}   args
 * @param {object}   args.source       RowSource or descriptor ({ type:'csv', path })
 * @param {object}   args.target       RowSource or descriptor
 * @param {string[]} [args.keyColumns] key columns (overrides rules.keyColumns)
 * @param {object}   [args.rules]      column types, tolerances, thresholds, flags
 * @param {string}   args.outputDir    base dir; artifacts go in <outputDir>/<runId>
 * @param {string}   [args.runId]      run identifier (generated if omitted)
 * @param {string}   [args.engine]     'in-memory' (default) | 'streaming'
 */
export async function runReconciliation({
  source,
  target,
  keyColumns = null,
  rules = {},
  outputDir = path.join(process.cwd(), 'artifacts', 'runs'),
  runId = 'run-' + Date.now().toString(36),
  engine = 'in-memory',
} = {}) {
  const startedAt = new Date().toISOString();

  const src = toSource(source);
  const tgt = toSource(target);

  const options = optionsFromRules(rules, keyColumns);
  // Make the evidence file's generatedAt deterministic with the run start.
  if (!options.now) options.now = startedAt;

  const effectiveRules = { ...options, engine };

  const result = await runEngine({ source: src, target: tgt, options, engine });
  const completedAt = new Date().toISOString();

  const artifacts = writeArtifacts({
    result,
    outputDir,
    runId,
    effectiveRules,
    engineVersion: ENGINE_VERSION,
    startedAt,
    completedAt,
    sourceName: src.name,
    targetName: tgt.name,
    keyColumns: options.key,
  });

  const findings = deriveFindings(result);
  const d = result.keyedDiff;

  return {
    runId,
    verdict: result.verdict,
    sourceRowCount: result.summary.rowCount.source,
    targetRowCount: result.summary.rowCount.target,
    matchedRows: d.matched,
    mismatchedRows: d.mismatched,
    missingRows: d.missingInTarget,
    extraRows: d.extraInTarget,
    aggregateFailures: aggregateFailureCount(result),
    findings,
    reportHtmlPath: artifacts.reportHtmlPath,
    evidenceJsonPath: artifacts.evidenceJsonPath,
    manifestPath: artifacts.manifestPath,
    evidenceHash: artifacts.evidenceHash,
    rulesHash: artifacts.rulesHash,
    engineVersion: ENGINE_VERSION,
    startedAt,
    completedAt,
    result,
  };
}

// --- re-exports: the low-level engine, unchanged ---------------------------
// The CLI and tests use these directly; exposing them keeps "one engine".
export { reconcile } from './src/reconcile.js';
export { mergeJoinReconcile } from './src/mergejoin.js';
export { renderReport } from './src/report.js';
export {
  csvSource,
  jsonlSource,
  arraySource,
  sourceFromPath,
} from './src/rowsource.js';
export { sqlSource, arrayConnector } from './src/sqlsource.js';
export { createDatabricksConnector } from './src/connectors/databricks.js';
export { createSnowflakeConnector } from './src/connectors/snowflake.js';
// Legacy / on-prem warehouse connectors (all lazy-load their optional driver).
// ODBC is the multiplier: one connector reaches Sybase, Informix, Teradata,
// Netezza, Vertica, HANA, … via a DSN or connection string.
export { createOracleConnector } from './src/connectors/oracle.js';
export { createMssqlConnector } from './src/connectors/mssql.js';
export { createDb2Connector } from './src/connectors/db2.js';
export { createOdbcConnector } from './src/connectors/odbc.js';
// Warehouse + lakehouse breadth: Postgres/Redshift (pg), BigQuery
// (@google-cloud/bigquery), and Iceberg/Delta via a Trino engine (trino-client).
// Each lazy-loads its optional driver, exactly like the connectors above.
export { createPostgresConnector, createRedshiftConnector } from './src/connectors/postgres.js';
export { createBigQueryConnector } from './src/connectors/bigquery.js';
export { createIcebergConnector, createDeltaConnector } from './src/connectors/lakehouse.js';
export { sortByKey, keyLabel, orderBySQL } from './src/keyorder.js';
export { CLASSES, SEVERITY } from './src/diagnosis.js';

// schema-drift, declarative assertions, partitioned execution, and pushdown —
// the deterministic extensions layered on the same engine surface.
export { diffSchema, normalizeType, SCHEMA_DRIFT } from './src/schema.js';
export {
  evaluateAssertions,
  createAssertionEvaluator,
  normalizeAssertions,
} from './src/assertions.js';
export { combineAggregateOutputs } from './src/aggregate.js';
export {
  partitionedReconcile,
  mergeResults,
  rangePredicateSQL,
  splitRanges,
} from './src/partition.js';
export {
  aggregateGateSQL,
  pushdownAggregateGate,
  countPushdown,
} from './src/pushdown.js';
export { escalateVerdict, maxVerdict } from './src/verdict.js';

// evidence + findings helpers
export {
  buildSource,
  optionsFromRules,
  runEngine,
  writeArtifacts,
} from './src/engine-run.js';
export { deriveFindings } from './src/findings.js';
export { evidenceHash, rulesHash, buildManifest, evidenceProjection };

// evidence signature verification (offline auditor side; no private key here)
export {
  verifyEvidenceSignature,
  publicKeyFromString,
  SIGNATURE_FILE,
  RECONCILIATION_FILE,
} from './src/signature.js';

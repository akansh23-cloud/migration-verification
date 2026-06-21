// engine-run.js
// The shared execution seam. Both the CLI (bin/reconcile.js) and the API run
// reconciliations through this module so there is exactly ONE place that turns
// a (source, target, rules) triple into an engine result and on-disk evidence.
//
// It does not contain any reconciliation logic of its own — it calls the
// existing, unchanged engine (reconcile / mergeJoinReconcile) and the existing
// report renderer. It only:
//   * builds RowSources from plain descriptors ({ type: 'csv', path }),
//   * maps a `rules` object to the engine's options,
//   * runs the chosen engine, and
//   * writes reconciliation.json + report.html + manifest.json for a run.

import fs from 'node:fs';
import path from 'node:path';

import { reconcile } from './reconcile.js';
import { mergeJoinReconcile } from './mergejoin.js';
import { renderReport } from './report.js';
import { sourceFromPath, csvSource, jsonlSource, arraySource } from './rowsource.js';
import { sortByKey } from './keyorder.js';
import { buildManifest, rulesHash, evidenceHash } from './evidence.js';

// --- source construction ---------------------------------------------------

// Turn a serialisable descriptor into a RowSource. Only file/array sources are
// built here — live-warehouse sources (snowflake/databricks) are constructed by
// the CLI's connector path, which owns credentials and async drivers.
export function buildSource(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') {
    throw new Error('source descriptor must be an object like { type: "csv", path: "..." }');
  }
  const type = String(descriptor.type || '').toLowerCase();
  switch (type) {
    case 'csv':
      if (!descriptor.path) throw new Error('csv source requires a "path"');
      return csvSource(descriptor.path);
    case 'jsonl':
      if (!descriptor.path) throw new Error('jsonl source requires a "path"');
      return jsonlSource(descriptor.path);
    case 'file':
    case 'auto':
      if (!descriptor.path) throw new Error('file source requires a "path"');
      return sourceFromPath(descriptor.path);
    case 'array':
      return arraySource(descriptor.rows || [], descriptor.columns, descriptor.name || 'memory');
    case 'snowflake':
    case 'databricks':
    case 'sql':
      throw new Error(
        `Live "${type}" sources are not executed by the synchronous engine-run path. ` +
        'Use the CLI connector flow (--connector ' + type + ') for live tables; ' +
        'a queued worker for live runs is on the roadmap.'
      );
    default:
      throw new Error(`Unknown source type "${descriptor.type}". Supported here: csv, jsonl, array.`);
  }
}

// --- rules -> engine options ------------------------------------------------

// Map a high-level `rules` object (stored per table-pair) to the options the
// engine actually consumes. Accepts a few aliases so callers can be forgiving.
export function optionsFromRules(rules = {}, keyColumns = null) {
  const key = (keyColumns && keyColumns.length ? keyColumns : rules.keyColumns) || null;
  const colTypes = rules.columnTypes || rules.colTypes || rules.types || {};
  const o = {
    key: Array.isArray(key) && key.length ? key.slice() : null,
    colTypes,
    // Source-side declared types, used for schema-drift RETYPE detection. Only a
    // distinct source type map produces a retype finding; absent, the engine
    // conservatively reports no retypes. Accepts a few aliases.
    sourceColTypes: rules.sourceColumnTypes || rules.sourceColTypes || rules.sourceTypes || undefined,
    tableLabel: rules.tableLabel ?? null,
    fullDiffThreshold: rules.fullDiffThreshold,
    targetSampleRows: rules.targetSampleRows,
    modulus: rules.modulus,
    atol: rules.atol,
    rtol: rules.rtol,
    trimStrings: !!rules.trimStrings,
    caseInsensitive: !!rules.caseInsensitive,
    treatEmptyStringAsNull: !!(rules.treatEmptyStringAsNull ?? rules.emptyAsNull),
    diagnose: rules.diagnose !== false,
    diagnoseCap: rules.diagnoseCap,
    excludeColumns: rules.excludeColumns || [],
    // Schema-drift is on by default; allow rules to turn it off explicitly.
    schemaDrift: rules.schemaDrift === false ? false : undefined,
    // Declarative assertions (and the column_compare sugar `columnRules`). Passed
    // straight through to the engine, which evaluates them deterministically.
    assertions: Array.isArray(rules.assertions) && rules.assertions.length ? rules.assertions : undefined,
    columnRules: rules.columnRules && Object.keys(rules.columnRules).length ? rules.columnRules : undefined,
  };
  if (rules.now) o.now = rules.now;
  // strip undefined so the engine applies its own defaults
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

// --- run a built source pair through the engine -----------------------------

// engine: 'in-memory' (default) or 'streaming'. For file/array sources the
// streaming engine needs the rows sorted by key first (a live warehouse streams
// them already sorted via ORDER BY — that is where constant memory pays off).
export async function runEngine({ source, target, options, engine = 'in-memory' }) {
  if (engine === 'streaming') {
    if (!options.key) throw new Error('streaming engine requires options.key (the merge ordering)');
    // A pre-ordered source (a live sqlSource, identified by .sql()) already
    // emits rows sorted by key from the database, so it streams straight into
    // the constant-memory merge-join. A sync file/array source is materialised
    // and sorted here to match the engine key order. The all-file path stays
    // byte-for-byte the previous behaviour (live=false, rowCount=max length).
    let maxRows = 0;
    const prep = (s) => {
      if (typeof s.sql === 'function') return s; // live, DB-sorted async stream
      const rows = [...s.rows()];
      if (rows.length > maxRows) maxRows = rows.length;
      return arraySource(sortByKey(rows, options.key, options.colTypes, options), s.columns(), s.name);
    };
    const src = prep(source);
    const tgt = prep(target);
    const live = typeof source.sql === 'function' || typeof target.sql === 'function';
    // Live streams have no cheap length; honour an explicit COUNT(*) hint if the
    // caller supplied one, else full coverage (mergeJoinReconcile's default).
    const rowCount = live ? options.rowCount : maxRows;
    return mergeJoinReconcile(src, tgt, { ...options, rowCount });
  }
  return reconcile(source, target, options);
}

// --- write the evidence artifacts for a run ---------------------------------

// Writes <outputDir>/<runId>/{reconciliation.json,report.html,manifest.json}
// and returns the absolute paths plus the content hashes.
export function writeArtifacts({
  result,
  outputDir,
  runId,
  effectiveRules,
  engineVersion,
  startedAt,
  completedAt,
  sourceName,
  targetName,
  keyColumns,
}) {
  const runDir = path.join(outputDir, runId);
  fs.mkdirSync(runDir, { recursive: true });

  const evidenceJsonPath = path.join(runDir, 'reconciliation.json');
  const reportHtmlPath = path.join(runDir, 'report.html');
  const manifestPath = path.join(runDir, 'manifest.json');

  // The full result is the product; write it human-readable.
  fs.writeFileSync(evidenceJsonPath, JSON.stringify(result, null, 2));
  fs.writeFileSync(reportHtmlPath, renderReport(result));

  const manifest = buildManifest({
    runId,
    engineVersion,
    startedAt,
    completedAt,
    sourceName,
    targetName,
    keyColumns,
    effectiveRules,
    result,
  });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  return {
    runDir,
    evidenceJsonPath,
    reportHtmlPath,
    manifestPath,
    evidenceHash: manifest.evidenceHash,
    rulesHash: manifest.rulesHash,
    manifest,
  };
}

// Re-export for callers that want just the hashes without writing.
export { rulesHash, evidenceHash };

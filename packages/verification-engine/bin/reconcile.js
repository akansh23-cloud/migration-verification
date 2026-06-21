#!/usr/bin/env node
// bin/reconcile.js
// CLI for the verification harness. Proves a migrated target table matches its
// source and writes evidence (reconciliation.json + report.html).
//
// File reconciliation (in-memory engine, default):
//   node bin/reconcile.js \
//     --source path/to/source.csv \
//     --target path/to/target.csv \
//     --key id \                         # composite: --key "order_id,line_id"
//     --types path/to/types.json \       # { "col": "TARGET_TYPE", ... } (optional)
//     --label "app.customer" \
//     --full-diff-threshold 500000 --target-sample-rows 50000 \
//     --atol 1e-6 --rtol 1e-9 \
//     --out out
//
// Streaming engine over the same files (constant row memory, single pass):
//   ... add --streaming        (sorts each file by key, then merge-joins)
//
// Live warehouse tables (streaming merge-join over sorted result sets):
//   node bin/reconcile.js --connector snowflake \
//     --connection conn.json \           # driver connect options
//     --source-table CORE.ACCOUNTS_OLD --target-table CORE.ACCOUNTS \
//     --types types.json --key id --out out
//   --connector databricks works the same way (conn.json: { host, path, token }).
//   The driver is an optional dependency: `npm install snowflake-sdk`
//   (or `npm install @databricks/sql`).
//
// With no args it runs the bundled example pair, including the deliberately
// broken target, so the tool is demonstrable out of the box.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// The CLI runs through the SAME packaged engine API the platform's server uses
// (../index.js -> runEngine). The renderer and the file source factory are the
// engine's own re-exports. Behaviour, flags, and output are unchanged.
import { renderReport, sourceFromPath, sqlSource, runEngine, mergeJoinReconcile } from '../index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      out[key] = val;
    }
  }
  return out;
}

function loadJson(p, what) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { console.error(`Could not parse ${what}: ${e.message}`); process.exit(1); }
}

function typesFromAssessment(p, tableName) {
  const a = loadJson(p, 'assessment');
  const t = (a.tables || []).find((x) => x.name === tableName) || (a.tables || [])[0];
  const m = {};
  if (t) for (const mp of t.mappings) m[mp.column] = mp.targetType;
  return m;
}

function commonOptions(args, colTypes, usingExample) {
  const key = typeof args.key === 'string'
    ? args.key.split(',').map((s) => s.trim()).filter(Boolean)
    : (usingExample ? ['id'] : null);
  return {
    key,
    colTypes,
    tableLabel: args.label || null,
    fullDiffThreshold: args['full-diff-threshold'] ? Number(args['full-diff-threshold']) : undefined,
    targetSampleRows: args['target-sample-rows'] ? Number(args['target-sample-rows']) : undefined,
    modulus: args.modulus ? Number(args.modulus) : undefined,
    atol: args.atol !== undefined ? Number(args.atol) : undefined,
    rtol: args.rtol !== undefined ? Number(args.rtol) : undefined,
    trimStrings: !!args['trim-strings'],
    caseInsensitive: !!args['case-insensitive'],
    treatEmptyStringAsNull: !!args['empty-as-null'],
    diagnose: !args['no-diagnose'],
    diagnoseCap: args['diagnose-cap'] ? Number(args['diagnose-cap']) : undefined,
  };
}

// --- engines ---------------------------------------------------------------

function runInMemoryFiles(srcPath, tgtPath, opts) {
  return runEngine({ source: sourceFromPath(srcPath), target: sourceFromPath(tgtPath), options: opts, engine: 'in-memory' });
}

function runStreamingFiles(srcPath, tgtPath, opts) {
  // The merge-join needs key-sorted input; for files that sort happens in
  // memory (a live warehouse streams ORDER BY <key>, which is where the
  // constant-memory property actually pays off — see the connector path).
  // Delegated to the packaged engine so the CLI and API share one code path.
  return runEngine({ source: sourceFromPath(srcPath), target: sourceFromPath(tgtPath), options: opts, engine: 'streaming' });
}

async function makeConnector(args) {
  const config = loadJson(args.connection, 'connection file');
  switch (args.connector) {
    case 'snowflake': {
      const { createSnowflakeConnector } = await import('../src/connectors/snowflake.js');
      return createSnowflakeConnector(config);
    }
    case 'databricks': {
      const { createDatabricksConnector } = await import('../src/connectors/databricks.js');
      return createDatabricksConnector(config);
    }
    default:
      console.error(`Unknown --connector '${args.connector}'. Supported: snowflake, databricks.`);
      process.exit(1);
  }
}

async function runLiveConnector(args, opts) {
  const selfTest = !!args['self-test'];
  const srcTable = args['source-table'];
  // --self-test reconciles a table against ITSELF: a zero-side-effect proof
  // that auth, streaming, key ordering, and the engine all work against the
  // live warehouse. It must come back PASS (every row matches itself).
  const tgtTable = selfTest ? srcTable : args['target-table'];
  if (!srcTable || !tgtTable) {
    console.error(selfTest
      ? `${args.connector} --self-test needs --source-table.`
      : `${args.connector} mode needs --source-table and --target-table.`);
    process.exit(1);
  }
  const columns = typeof args.columns === 'string'
    ? args.columns.split(',').map((s) => s.trim()).filter(Boolean)
    : Object.keys(opts.colTypes);
  if (!columns.length) { console.error('Provide --columns or --types so the projection is known.'); process.exit(1); }
  if (!opts.key) { console.error(`${args.connector} mode requires --key.`); process.exit(1); }

  // The merge-join pulls both streams concurrently, so source and target each
  // get their OWN connector (independent connection/session). This avoids any
  // single-session "two open cursors" contention in the underlying driver.
  const srcConn = await makeConnector(args);
  const tgtConn = await makeConnector(args);
  try {
    const source = sqlSource(srcConn, { table: srcTable, columns, key: opts.key, name: `${args.connector}:${srcTable}` });
    const target = sqlSource(tgtConn, { table: tgtTable, columns, key: opts.key, name: `${args.connector}:${tgtTable}${selfTest ? ' (self-test)' : ''}` });
    const rowCount = await srcConn.count(srcTable);
    const result = await mergeJoinReconcile(source, target, { ...opts, rowCount });
    if (selfTest) result.meta.tableLabel = `${args.connector} self-test: ${srcTable}`;
    return result;
  } finally {
    await Promise.allSettled([srcConn.close(), tgtConn.close()]);
  }
}

// --- output ----------------------------------------------------------------

function emit(result, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, 'reconciliation.json');
  const htmlPath = path.join(outDir, 'report.html');
  fs.writeFileSync(jsonPath, JSON.stringify(result, null, 2));
  fs.writeFileSync(htmlPath, renderReport(result));

  const d = result.keyedDiff;
  const mark = result.verdict === 'PASS' ? '\u2713' : result.verdict === 'WARN' ? '!' : '\u2717';
  console.log(`\n  Reconciliation \u2014 ${result.meta.tableLabel || (result.meta.source + ' vs ' + result.meta.target)}`);
  console.log('  ' + '-'.repeat(56));
  console.log(`  Engine         : ${result.meta.engine || 'in-memory'}`);
  console.log(`  Verdict        : ${mark} ${result.verdict}`);
  console.log(`  Rows           : ${result.summary.rowCount.source.toLocaleString()} source / ${result.summary.rowCount.target.toLocaleString()} target`);
  console.log(`  Coverage       : ${result.coverage.mode}${result.coverage.mode === 'sampled' ? ` (${(result.coverage.rate * 100).toPrecision(3)}%)` : ''}`);
  console.log(`  Keyed diff     : ${d.matched.toLocaleString()} matched \u00b7 ${d.mismatched} mismatched \u00b7 ${d.missingInTarget} missing \u00b7 ${d.extraInTarget} extra`);
  if (result.tolerance.columns.length) console.log(`  Tolerance      : ${result.tolerance.mismatched} out-of-tolerance (${result.tolerance.columns.join(', ')})`);
  const aggFails = result.aggregate.checks.filter((c) => c.verdict === 'FAIL').length;
  console.log(`  Aggregate gate : ${aggFails === 0 ? 'clean' : aggFails + ' failing check(s)'}`);
  if (result.diagnosis && result.diagnosis.findingsTotal) {
    const sh = result.diagnosis.severityHeadline;
    const bs = sh.bySeverity;
    const parts = ['critical', 'high', 'medium', 'low', 'cosmetic'].filter((k) => bs[k]).map((k) => `${bs[k]} ${k}`);
    const top = result.diagnosis.byClass[0];
    console.log(`  Diagnosis      : ${parts.join(', ')} \u00b7 top: ${top.class} \u00d7${top.count}`);
    console.log(`                   > ${sh.interpretation}`);
  }
  console.log('  ' + '-'.repeat(56));
  console.log(`  JSON  -> ${path.relative(process.cwd(), jsonPath)}`);
  console.log(`  HTML  -> ${path.relative(process.cwd(), htmlPath)}\n`);
  if (result.meta.tableLabel && /self-test/.test(result.meta.tableLabel)) {
    const ok = result.verdict === 'PASS';
    console.log(ok
      ? `  \u2713 LIVE SELF-TEST PASSED \u2014 connector, streaming, key ordering, and engine all work end-to-end.\n`
      : `  \u2717 LIVE SELF-TEST FAILED \u2014 a table reconciled against itself did not return PASS; check key uniqueness/ordering and the column/type mapping.\n`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = args.out || path.join(root, 'out');

  // Resolve types once for every engine.
  const liveConnector = typeof args.connector === 'string';
  const usingExample = !liveConnector && (!args.source || !args.target);
  let colTypes = {};
  if (args.types) colTypes = loadJson(args.types, 'types file');
  else if (args.assessment) colTypes = typesFromAssessment(args.assessment, args.label);
  else if (usingExample) colTypes = loadJson(path.join(root, 'examples', 'types.json'), 'example types');

  const opts = commonOptions(args, colTypes, usingExample);

  let result;
  if (liveConnector) {
    result = await runLiveConnector(args, opts);
  } else {
    const srcPath = args.source || path.join(root, 'examples', 'source.csv');
    const tgtPath = args.target || path.join(root, 'examples', 'target_broken.csv');
    for (const p of [srcPath, tgtPath]) {
      if (!fs.existsSync(p)) { console.error(`File not found: ${p}`); process.exit(1); }
    }
    if (!opts.tableLabel && usingExample) opts.tableLabel = 'example.events (with planted defects)';
    if (args.streaming) {
      if (!opts.key) { console.error('--streaming requires --key (the merge ordering).'); process.exit(1); }
      result = await runStreamingFiles(srcPath, tgtPath, opts);
    } else {
      result = await runInMemoryFiles(srcPath, tgtPath, opts);
    }
  }

  emit(result, outDir);
}

main().catch((e) => { console.error('\n  ' + e.message + '\n'); process.exit(1); });

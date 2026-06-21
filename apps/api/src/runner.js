// runner.js
// Executes one verification run end-to-end and persists the outcome. Called by
// the worker (worker.js) off the request path. Local CSV/JSONL pairs and LIVE
// warehouse pairs (Databricks) both run through the single engine pipeline:
//   * file sources  -> a {type, path} descriptor the engine turns into a source
//   * live sources  -> a connector (from the connection-profile store) wrapped
//                      in sqlSource and streamed via the merge-join engine
//
// The verdict, counts, hashes, and evidence come straight from the engine.
// Nothing here interprets or overrides them. Credentials are resolved from the
// encrypted profile store only to open the connection, and are never persisted
// on the run or returned to a client.

import fs from 'node:fs';
import path from 'node:path';
import { runReconciliation, sqlSource, arraySource, SIGNATURE_FILE } from '@map/verification-engine';
import { isLocalFileType, isLiveType } from '@map/shared';
import { RUNS_DIR, resolveDataPath } from './config.js';
import { buildConnector as defaultBuildConnector } from './connectors.js';
import { publishEvidence } from './evidence-store.js';
import { signEvidenceHash as defaultSignEvidenceHash } from './signing.js';

// Resolve a file descriptor against DATA_ROOT and confirm the file exists.
function prepareLocalDescriptor(descriptor, side) {
  const type = String(descriptor?.type || '').toLowerCase();
  let path;
  try {
    path = resolveDataPath(descriptor.path);
  } catch (e) {
    if (e?.code === 'PATH_OUTSIDE_ROOT') {
      const err = new Error(`${side} ${e.message}`);
      err.code = e.code;
      throw err;
    }
    throw e;
  }
  if (!path || !fs.existsSync(path)) {
    const err = new Error(`${side} file not found: ${descriptor.path}`);
    err.code = 'FILE_NOT_FOUND';
    throw err;
  }
  return { type, path };
}

// Columns the engine compares for a live source: explicit descriptor.columns,
// else the rules.columnTypes keys. Key columns are always included so the row
// objects carry the join key and ORDER BY is valid.
function liveColumns(descriptor, rules, keyColumns) {
  let cols = Array.isArray(descriptor.columns) && descriptor.columns.length
    ? descriptor.columns.slice()
    : Object.keys(rules.columnTypes || rules.colTypes || rules.types || {});
  if (!cols.length) {
    const err = new Error(
      `Live "${descriptor.type}" source requires columns: set descriptor.columns or rules.columnTypes.`
    );
    err.code = 'NO_COLUMNS';
    throw err;
  }
  const set = new Set(cols);
  for (const k of keyColumns || []) if (!set.has(k)) { cols.push(k); set.add(k); }
  return cols;
}

// Resolve the connection config for a live descriptor: from an encrypted
// connection profile (preferred) or from inline fields on the descriptor.
async function resolveConnConfig(store, descriptor, side) {
  const type = String(descriptor.type).toLowerCase();
  if (descriptor.connectionProfileId) {
    const full = await store.resolveConnectionConfig(descriptor.connectionProfileId);
    if (!full) {
      const err = new Error(`${side} connection profile not found: ${descriptor.connectionProfileId}`);
      err.code = 'PROFILE_NOT_FOUND';
      throw err;
    }
    if (String(full.type).toLowerCase() !== type) {
      const err = new Error(`${side} profile type "${full.type}" does not match descriptor type "${type}".`);
      err.code = 'PROFILE_TYPE_MISMATCH';
      throw err;
    }
    const { type: _t, ...connOpts } = full;
    return connOpts;
  }
  // Inline (legacy) credentials carried on the descriptor.
  const { type: _t, table, columns, where, connectionProfileId, name, ...connOpts } = descriptor;
  return connOpts;
}

// Build the engine source for one side (file descriptor or live sqlSource),
// tracking opened connectors so the caller can close them.
//
// clientSort (collation safety): the streaming merge-join requires both sides
// to arrive in the engine's canonical key order. Most engines can emit that
// order via ORDER BY, but some legacy ones cannot be trusted to (Db2 z/OS
// EBCDIC, SQL Server CI/AI collations, Sybase/Teradata sort orders) — their
// ORDER BY is a different collation, which the fail-loud streaming engine would
// (correctly) reject rather than silently mis-reconcile. When a side sets
// `clientSort:true` (or rules.clientSort applies to all live sides), we pull it
// WITHOUT an ORDER BY and materialize it into an in-memory arraySource; the
// run then uses the order-independent in-memory engine, which keys both sides
// canonically. The verdict, counts, and evidence hash are identical to a sorted
// streaming run — the only cost is that the materialized side is held in memory.
async function buildSide(store, descriptor, side, ctx) {
  const { keyColumns, rules, connectorFactory, connectors } = ctx;
  const type = String(descriptor?.type || '').toLowerCase();
  if (isLocalFileType(type)) {
    return { source: prepareLocalDescriptor(descriptor, side), live: false, clientSorted: false };
  }
  if (isLiveType(type)) {
    if (!descriptor.table) {
      const err = new Error(`Live "${type}" ${side} requires a "table".`);
      err.code = 'NO_TABLE';
      throw err;
    }
    const connConfig = await resolveConnConfig(store, descriptor, side);
    const connector = await connectorFactory(type, connConfig);
    connectors.push(connector);
    const columns = liveColumns(descriptor, rules, keyColumns);
    const key = keyColumns && keyColumns.length ? keyColumns : (rules.keyColumns || []);
    const clientSort = descriptor.clientSort === true || rules.clientSort === true;
    if (clientSort) {
      // Pull unordered (no ORDER BY pushed down) and materialize. The engine
      // sorts/keys canonically, so the source engine's collation is irrelevant.
      const unsorted = sqlSource(connector, {
        table: descriptor.table, columns, key,
        where: descriptor.where || null, ordered: false,
        name: `${type}:${descriptor.table}`,
      });
      const buffered = [];
      for await (const row of unsorted.rows()) buffered.push(row);
      return {
        source: arraySource(buffered, columns, `${type}:${descriptor.table}`),
        live: true,
        clientSorted: true,
      };
    }
    return {
      source: sqlSource(connector, { table: descriptor.table, columns, key, where: descriptor.where || null, name: `${type}:${descriptor.table}` }),
      live: true,
      clientSorted: false,
    };
  }
  const err = new Error(
    `Unsupported ${side} type "${descriptor?.type}". Use csv, jsonl, or a live profile ` +
    `(databricks, oracle, sqlserver, db2, odbc).`
  );
  err.code = 'BAD_TYPE';
  throw err;
}

/**
 * Execute a previously-created run row. Updates it to completed/failed and
 * inserts findings. Returns the refreshed run row.
 *
 * @param {object} store      createStore(db) instance
 * @param {object} run        the run row (must have id, project_id, table_pair_id)
 * @param {object} tablePair  the table_pairs row
 * @param {object} [opts]     { engine, connectorFactory }
 */
export async function executeRun(store, run, tablePair, opts = {}) {
  const connectorFactory = opts.connectorFactory || defaultBuildConnector;
  const signEvidenceHash = opts.signEvidenceHash || defaultSignEvidenceHash;

  let sourceCfg, targetCfg, keyColumns, rules;
  try {
    sourceCfg = JSON.parse(tablePair.source_config_json);
    targetCfg = JSON.parse(tablePair.target_config_json);
    keyColumns = JSON.parse(tablePair.key_columns_json);
    rules = JSON.parse(tablePair.rules_json);
  } catch (e) {
    return store.failRun(run.id, 'Corrupt table-pair configuration: ' + e.message);
  }

  // The run row already carries its workspace; evidence objects are stored
  // under that workspace's prefix so tenants never share an object path.
  const workspaceId = run.workspace_id;

  const connectors = [];
  let built;
  try {
    const ctx = { keyColumns, rules, connectorFactory, connectors };
    const s = await buildSide(store, sourceCfg, 'source', ctx);
    const t = await buildSide(store, targetCfg, 'target', ctx);
    built = { source: s.source, target: t.source, live: s.live || t.live, clientSorted: s.clientSorted || t.clientSorted };
  } catch (e) {
    for (const c of connectors) { try { await c.close?.(); } catch { /* ignore */ } }
    return store.failRun(run.id, e.message);
  }

  // Engine selection. A clientSort-materialized side is an in-memory array and
  // is order-independent, so it runs on the in-memory engine (which keys both
  // sides canonically). Otherwise live streams use the streaming merge-join,
  // and pure-file runs honour the requested/default engine.
  const requestedEngine = opts.engine || run.engine || rules.engine || 'in-memory';
  const engine = built.clientSorted ? 'in-memory' : (built.live ? 'streaming' : requestedEngine);

  try {
    const result = await runReconciliation({
      source: built.source,
      target: built.target,
      keyColumns,
      rules,
      outputDir: RUNS_DIR,
      runId: run.id,
      engine,
    });
    // Sign the bundle: the engine already produced the deterministic
    // evidenceHash; we WRAP it with an Ed25519 signature and write signature.json
    // INTO the bundle (alongside reconciliation.json) so it travels with the
    // evidence — to disk and to S3. Signing never touches the hash/verdict.
    let signatureJsonLocal = null;
    try {
      const sig = signEvidenceHash(result.evidenceHash, { engineVersion: result.engineVersion });
      const bundleDir = path.dirname(result.manifestPath || result.evidenceJsonPath);
      signatureJsonLocal = path.join(bundleDir, SIGNATURE_FILE);
      fs.writeFileSync(signatureJsonLocal, JSON.stringify(sig, null, 2));
      result.evidenceSignature = sig.signature;
      result.signingPublicKey = sig.publicKey;
      result.signingKeyId = sig.keyId;
      result.signatureAlg = sig.alg;
    } catch (e) {
      // Signing failure must not silently drop the evidence; surface it.
      return store.failRun(run.id, 'Evidence signing error: ' + (e?.message || String(e)));
    }

    // Publish the bundle to the evidence store (local no-op, or S3 with WORM)
    // and persist the returned locators. The engine already computed the hash,
    // so where the bundle lives never changes the evidenceHash.
    const locators = await publishEvidence(
      run.id,
      { evidence: result.evidenceJsonPath, report: result.reportHtmlPath, manifest: result.manifestPath, signature: signatureJsonLocal },
      opts.evidenceStore,
      { workspaceId },
    );
    result.evidenceJsonPath = locators.evidence ?? result.evidenceJsonPath;
    result.reportHtmlPath = locators.report ?? result.reportHtmlPath;
    result.manifestPath = locators.manifest ?? result.manifestPath;
    result.signatureJsonPath = locators.signature ?? signatureJsonLocal;

    await store.completeRun(run.id, result);
    if (result.findings && result.findings.length) {
      await store.insertFindings(run.id, result.findings);
    }
    return store.getRun(run.id);
  } catch (e) {
    return store.failRun(run.id, 'Engine error: ' + (e?.message || String(e)));
  } finally {
    for (const c of connectors) { try { await c.close?.(); } catch { /* ignore */ } }
  }
}

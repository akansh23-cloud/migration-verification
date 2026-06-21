// test/sdk.test.js
// End-to-end wiring for the pipeline SDK + CLI (Phase 5, #13): trigger -> run ->
// result, gated on a policy, with idempotent retries. It boots a REAL open-mode
// MAP server and a REAL run worker (the unchanged deterministic pipeline), then
// drives them only through the SDK's public surface and the map-verify CLI —
// proving the SDK never needs to fork the engine.
//
// Topology: a file-backed SQLite DB with TWO connections — one for the HTTP
// server, one for the background worker — which is exactly the concurrency model
// the atomic run-claim is built for (WAL + BEGIN IMMEDIATE serialises writers),
// so awaitRun() and runAndGate() observe real pending -> completed transitions
// driven off the request path.
//
// What it guarantees:
//   * trigger -> await surfaces the AUTHORITATIVE verdict + evidenceHash;
//   * a retried trigger with the SAME idempotency key returns the SAME run (no
//     duplicate), a different key starts a new run;
//   * the gate blocks/passes per policy (fail / warn / none);
//   * the evidence verifies BOTH server-side and offline via the engine's F1
//     surface (verifyEvidenceOffline reuses verifyEvidenceSignature);
//   * the CLI exits 0 (pass) / 1 (gate fail) / 2 (operational) accordingly.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { openDb } from '../../../apps/api/src/db.js';
import { createStore } from '../../../apps/api/src/store.js';
import { createServer } from '../../../apps/api/src/server.js';
import { runWorker } from '../../../apps/api/src/worker.js';
import { createClient, MapApiError } from '../index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '..', 'bin', 'map-verify.js');
const ENGINE_EX = 'packages/verification-engine/examples';

// A pair whose target is the deliberately-broken example -> stable FAIL.
const FAIL_PAIR = {
  name: 'fail-pair',
  source: { type: 'csv', path: `${ENGINE_EX}/source.csv` },
  target: { type: 'csv', path: `${ENGINE_EX}/target_broken.csv` },
  keyColumns: ['id'],
  rules: { columnTypes: { id: 'NUMBER(10)', amount: 'NUMBER(12,2)' } },
};
// Reconciling the source against ITSELF -> every row matches -> PASS.
const PASS_PAIR = {
  name: 'pass-pair',
  source: { type: 'csv', path: `${ENGINE_EX}/source.csv` },
  target: { type: 'csv', path: `${ENGINE_EX}/source.csv` },
  keyColumns: ['id'],
  rules: { columnTypes: { id: 'NUMBER(10)', amount: 'NUMBER(12,2)' } },
};

let ctx; // { srv, root, base, workerDriver, abort, dbPath, client, failTp, passTp, project }

before(async () => {
  const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'map-sdk-')), 'sdk.db');

  // Connection #1: the HTTP server (open mode — no auth, default workspace).
  const serverDriver = await openDb(dbPath);
  const base = createStore(serverDriver);
  const app = createServer(base, { authEnabled: false });
  const srv = await new Promise((r) => { const x = app.listen(0, () => r(x)); });
  const root = `http://127.0.0.1:${srv.address().port}`;

  // Seed a project + both table pairs directly through the store.
  const project = await base.createProject({ name: 'SDK Proj' });
  const failTp = await base.createTablePair(project.id, FAIL_PAIR);
  const passTp = await base.createTablePair(project.id, PASS_PAIR);

  // Connection #2: the background run worker draining the same WAL DB.
  const workerDriver = await openDb(dbPath);
  const workerBase = createStore(workerDriver);
  const abort = new AbortController();
  runWorker(workerBase, { intervalMs: 25, staleAfterMs: 60_000, signal: abort.signal }).catch(() => {});

  const client = createClient({ baseUrl: root, workspaceId: 'ws_default' });
  ctx = { srv, root, base, workerDriver, serverDriver, abort, dbPath, client, project, failTp, passTp };
});

after(async () => {
  if (!ctx) return;
  ctx.abort.abort();
  await new Promise((r) => ctx.srv.close(r));
  try { await ctx.workerDriver.close(); } catch { /* */ }
  try { await ctx.serverDriver.close(); } catch { /* */ }
  try { fs.rmSync(path.dirname(ctx.dbPath), { recursive: true, force: true }); } catch { /* */ }
});

// Spawn the CLI (async, so the parent's background worker keeps draining while
// the child polls). Returns { code, stdout, stderr }.
function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, MAP_API_URL: ctx.root, MAP_WORKSPACE_ID: 'ws_default', ...env },
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// ---------------------------------------------------------------------------
// SDK surface
// ---------------------------------------------------------------------------

test('SDK: trigger -> await surfaces the authoritative FAIL verdict + evidenceHash', async () => {
  const { run, deduplicated } = await ctx.client.triggerRun({ tablePairId: ctx.failTp.id, idempotencyKey: 'sdk-fail-1' });
  assert.equal(deduplicated, false, 'first trigger creates');
  assert.equal(run.status, 'pending');
  assert.equal(run.idempotencyKey, 'sdk-fail-1', 'the run echoes its idempotency key');

  const done = await ctx.client.awaitRun(run.id, { timeoutMs: 30_000, intervalMs: 25 });
  assert.equal(done.status, 'completed');
  assert.equal(done.verdict, 'FAIL', 'broken target -> FAIL (authoritative, from the engine)');
  assert.match(done.evidenceHash, /^sha256:[0-9a-f]{64}$/, 'evidenceHash is the engine fingerprint');
});

test('SDK idempotency: same key returns the SAME run; a new key starts a NEW run', async () => {
  const key = 'airflow:dag-x:task-y:2026-06-21';
  const first = await ctx.client.triggerRun({ tablePairId: ctx.failTp.id, idempotencyKey: key });
  const retry = await ctx.client.triggerRun({ tablePairId: ctx.failTp.id, idempotencyKey: key });
  assert.equal(retry.deduplicated, true, 'retry is a replay');
  assert.equal(retry.run.id, first.run.id, 'replay returns the same run — no duplicate');

  const other = await ctx.client.triggerRun({ tablePairId: ctx.failTp.id, idempotencyKey: key + ':different' });
  assert.equal(other.deduplicated, false);
  assert.notEqual(other.run.id, first.run.id, 'a different key is a different run');
});

test('SDK runAndGate: FAIL blocks under fail-on=fail; a different key is needed per logical run', async () => {
  const r = await ctx.client.runAndGate({
    tablePairId: ctx.failTp.id, idempotencyKey: 'gate-fail-1', failOn: 'fail', timeoutMs: 30_000, intervalMs: 25,
  });
  assert.equal(r.verdict, 'FAIL');
  assert.equal(r.gate.pass, false, 'FAIL must block a fail-on=fail gate');
  assert.match(r.evidenceHash, /^sha256:/);

  // The SAME completed run replays under fail-on=none -> reports, never blocks.
  const lenient = await ctx.client.runAndGate({
    tablePairId: ctx.failTp.id, idempotencyKey: 'gate-fail-1', failOn: 'none', timeoutMs: 30_000, intervalMs: 25,
  });
  assert.equal(lenient.deduplicated, true, 'same key -> same run');
  assert.equal(lenient.gate.pass, true, 'fail-on=none never blocks');
});

test('SDK runAndGate: a PASS run satisfies the gate', async () => {
  const r = await ctx.client.runAndGate({
    tablePairId: ctx.passTp.id, idempotencyKey: 'gate-pass-1', failOn: 'fail', timeoutMs: 30_000, intervalMs: 25,
  });
  assert.equal(r.verdict, 'PASS');
  assert.equal(r.gate.pass, true);
  // Under the strict policy, PASS still passes but WARN/FAIL would not.
  const strict = await ctx.client.runAndGate({
    tablePairId: ctx.passTp.id, idempotencyKey: 'gate-pass-1', failOn: 'warn', timeoutMs: 30_000, intervalMs: 25,
  });
  assert.equal(strict.gate.pass, true, 'a clean PASS clears fail-on=warn too');
});

test('SDK: evidence verifies BOTH server-side and offline (engine F1 surface)', async () => {
  const r = await ctx.client.runAndGate({ tablePairId: ctx.passTp.id, idempotencyKey: 'verify-1', timeoutMs: 30_000, intervalMs: 25 });
  // server-side verify endpoint
  const sv = await ctx.client.verify(r.runId);
  assert.equal(sv.verified, true, 'server-side recompute + signature check passes');
  assert.equal(sv.recordedEvidenceHash, r.evidenceHash);
  // zero-trust offline verify reusing the engine's verifyEvidenceSignature
  const ov = await ctx.client.verifyEvidenceOffline(r.runId);
  assert.equal(ov.ok, true, 'offline signature verification passes');
  assert.equal(ov.recomputedHash, r.evidenceHash, 'offline recompute matches the run\'s evidenceHash');
});

test('SDK: a missing table pair is an operational error (404), not a silent pass', async () => {
  await assert.rejects(
    () => ctx.client.triggerRun({ tablePairId: 'tp_does_not_exist' }),
    (e) => e instanceof MapApiError && e.status === 404
  );
});

// ---------------------------------------------------------------------------
// CLI (the pipeline gate)
// ---------------------------------------------------------------------------

test('CLI: a FAIL run exits 1 (gate fail) under the default policy; --fail-on none exits 0', async () => {
  const blocked = await runCli(['--table-pair', ctx.failTp.id, '--idempotency-key', 'cli-fail-1', '--timeout', '30000', '--interval', '25']);
  assert.equal(blocked.code, 1, `expected gate-fail exit 1; stderr=${blocked.stderr}`);
  assert.match(blocked.stdout, /BLOCK/);
  assert.match(blocked.stdout, /FAIL/);

  // Replay the SAME run under a report-only policy -> exit 0.
  const reported = await runCli(['--table-pair', ctx.failTp.id, '--idempotency-key', 'cli-fail-1', '--fail-on', 'none', '--timeout', '30000', '--interval', '25']);
  assert.equal(reported.code, 0, `fail-on=none should pass; stderr=${reported.stderr}`);
});

test('CLI: a PASS run exits 0 and --json carries the verdict + evidenceHash', async () => {
  const res = await runCli(['--table-pair', ctx.passTp.id, '--idempotency-key', 'cli-pass-1', '--json', '--verify-offline', '--timeout', '30000', '--interval', '25']);
  assert.equal(res.code, 0, `expected pass exit 0; stderr=${res.stderr}`);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.verdict, 'PASS');
  assert.match(out.evidenceHash, /^sha256:/);
  assert.equal(out.verify.ok, true, 'CLI --verify-offline verified the evidence');
  assert.equal(out.gate.pass, true);
});

test('CLI idempotency: two invocations with the same key resolve to the SAME run', async () => {
  const a = await runCli(['--table-pair', ctx.passTp.id, '--idempotency-key', 'cli-idem-1', '--json', '--timeout', '30000', '--interval', '25']);
  const b = await runCli(['--table-pair', ctx.passTp.id, '--idempotency-key', 'cli-idem-1', '--json', '--timeout', '30000', '--interval', '25']);
  assert.equal(a.code, 0); assert.equal(b.code, 0);
  const ra = JSON.parse(a.stdout); const rb = JSON.parse(b.stdout);
  assert.equal(ra.runId, rb.runId, 'same idempotency key -> same run across CLI invocations');
  assert.equal(rb.deduplicated, true, 'the second invocation is a replay');
});

test('CLI: a missing --table-pair exits 2 (operational)', async () => {
  const res = await runCli(['--json'], { MAP_TABLE_PAIR: '' });
  assert.equal(res.code, 2);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.exitCode, 2);
});

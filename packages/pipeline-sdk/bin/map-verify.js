#!/usr/bin/env node
// bin/map-verify.js
// The pipeline CLI for the Migration Assurance Platform. It triggers a
// verification, awaits the deterministic verdict, optionally re-verifies the
// signed evidence, prints the authoritative verdict + evidenceHash, and exits
// with a code a CI step or orchestrator task can gate on. It does NOT run the
// engine — it is a thin client over the MAP API (and, for --verify-offline,
// reuses the engine's own public signature verifier). Mirrors the engine CLIs'
// conventions: `--flag value` parsing, `--json` machine output, exit-code gating.
//
// Usage:
//   map-verify --table-pair tp_123 --idempotency-key "$CI_RUN_ID" \
//     --base-url https://map.example.com --token "$MAP_API_TOKEN" [--workspace ws_1]
//
// Most options fall back to environment variables so a pipeline sets them once:
//   --base-url        MAP_API_URL        (default http://localhost:4000)
//   --token           MAP_API_TOKEN      bearer token or scoped API key
//   --workspace       MAP_WORKSPACE_ID   X-Workspace-Id (session tokens; not API keys)
//   --table-pair      MAP_TABLE_PAIR     the migration to verify (REQUIRED)
//   --idempotency-key MAP_IDEMPOTENCY_KEY  dedup key so a RETRY is exactly-once
//   --engine          in-memory | streaming   optional engine override
//   --fail-on         none | fail (default) | warn   the gate policy
//   --wait / --no-wait        await the terminal verdict (default: wait)
//   --timeout <ms>            await timeout (default 600000)
//   --interval <ms>           poll interval (default 2000)
//   --verify                  server-side re-verify the evidence (hash + signature)
//   --verify-offline          zero-trust local verify via the engine's F1 surface
//   --json                    machine-readable output
//   -h, --help
//
// Exit codes (the gate):
//   0  the run completed and its verdict SATISFIES the policy (and, if asked,
//      its evidence verified)  -> proceed.
//   1  the run completed but its verdict VIOLATES the policy, OR the evidence
//      failed verification  -> the result is not acceptable; BLOCK.
//   2  operational error: bad arguments, auth/network failure, or a timeout
//      waiting for a terminal verdict  -> could not get a trustworthy answer.

import { createClient, evaluateGate, normalizeFailOn, MapApiError } from '../index.js';

const BOOLEAN_FLAGS = new Set(['wait', 'no-wait', 'verify', 'verify-offline', 'json', 'help', 'h']);

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { out.help = true; continue; }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (BOOLEAN_FLAGS.has(key)) { out[key] = true; continue; }
      const next = argv[i + 1];
      out[key] = next !== undefined && !next.startsWith('--') ? argv[++i] : true;
    } else {
      out._.push(a);
    }
  }
  return out;
}

function usage(stream = process.stdout) {
  stream.write(
    'map-verify — trigger a MAP verification, await its verdict, gate the pipeline.\n\n' +
    'Usage:\n' +
    '  map-verify --table-pair <id> [--idempotency-key <key>] [--fail-on fail|warn|none]\n' +
    '             [--base-url <url>] [--token <token>] [--workspace <id>]\n' +
    '             [--engine in-memory|streaming] [--no-wait] [--timeout <ms>] [--interval <ms>]\n' +
    '             [--verify | --verify-offline] [--json]\n\n' +
    'Env fallbacks: MAP_API_URL, MAP_API_TOKEN, MAP_WORKSPACE_ID, MAP_TABLE_PAIR, MAP_IDEMPOTENCY_KEY.\n' +
    'Exit: 0 gate pass · 1 gate fail / evidence invalid · 2 operational error.\n'
  );
}

const tick = (verdict) => (verdict === 'PASS' ? '\u2713' : verdict === 'WARN' ? '!' : '\u2717');

function printHuman(r, { tablePairId }) {
  const lines = [];
  lines.push('');
  lines.push(`  MAP verification \u2014 ${tablePairId}`);
  lines.push('  ' + '-'.repeat(56));
  lines.push(`  Run            : ${r.runId}${r.deduplicated ? ' (replayed \u2014 idempotent)' : ''}`);
  lines.push(`  Status         : ${r.run?.status ?? 'unknown'}`);
  if (r.waited) {
    lines.push(`  Verdict        : ${tick(r.verdict)} ${r.verdict ?? '(none)'}`);
    if (r.evidenceHash) lines.push(`  Evidence hash  : ${r.evidenceHash}`);
    if (r.run?.sourceRowCount != null || r.run?.targetRowCount != null) {
      lines.push(`  Rows           : ${r.run.sourceRowCount ?? '?'} source / ${r.run.targetRowCount ?? '?'} target`);
    }
    if (r.run?.errorMessage) lines.push(`  Error          : ${r.run.errorMessage}`);
  } else {
    lines.push('  Verdict        : (not awaited; --no-wait)');
  }
  if (r.verify) {
    const v = r.verify;
    const ok = v.verified ?? v.ok;
    const keyId = v.signature?.keyId ?? v.keyId ?? (v.checks ? '?' : null);
    lines.push(`  Evidence       : ${ok ? 'VALID' : 'INVALID'}${keyId ? ` (keyId=${keyId})` : ''}${ok ? '' : ` \u2014 ${v.reason || 'verification failed'}`}`);
  }
  lines.push(`  Gate           : ${r.gate.pass ? 'PASS' : 'BLOCK'} (${r.gate.reason})`);
  lines.push('  ' + '-'.repeat(56));
  process.stdout.write(lines.join('\n') + '\n');
}

function fail(json, exitCode, payload) {
  if (json) process.stdout.write(JSON.stringify({ ok: false, exitCode, ...payload }, null, 2) + '\n');
  else process.stderr.write(`\n  map-verify: ${payload.error || payload.reason || 'error'}\n`);
  process.exit(exitCode);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const json = !!args.json;
  if (args.help || args.h) { usage(); process.exit(0); }

  const baseUrl = args['base-url'] || process.env.MAP_API_URL || 'http://localhost:4000';
  const token = args.token || process.env.MAP_API_TOKEN || null;
  const workspaceId = args.workspace || process.env.MAP_WORKSPACE_ID || null;
  const tablePairId = args['table-pair'] || process.env.MAP_TABLE_PAIR || null;
  const idempotencyKey = args['idempotency-key'] || process.env.MAP_IDEMPOTENCY_KEY || null;
  const engine = typeof args.engine === 'string' ? args.engine : null;
  const wait = args['no-wait'] ? false : true;
  const timeoutMs = args.timeout ? Number(args.timeout) : 600000;
  const intervalMs = args.interval ? Number(args.interval) : 2000;
  const verify = !!args.verify;
  const verifyOffline = !!args['verify-offline'];

  if (!tablePairId) return fail(json, 2, { code: 'BAD_ARGS', error: 'a --table-pair (or MAP_TABLE_PAIR) is required' });
  let failOn;
  try { failOn = normalizeFailOn(args['fail-on'] ?? 'fail'); }
  catch (e) { return fail(json, 2, { code: 'BAD_POLICY', error: e.message }); }
  if (Number.isNaN(timeoutMs) || Number.isNaN(intervalMs)) {
    return fail(json, 2, { code: 'BAD_ARGS', error: '--timeout and --interval must be numbers (ms)' });
  }

  const client = createClient({ baseUrl, token, workspaceId });

  let result;
  try {
    result = await client.runAndGate({
      tablePairId, idempotencyKey, engine, failOn, wait, timeoutMs, intervalMs, verify, verifyOffline,
    });
  } catch (e) {
    // Any failure to OBTAIN a trustworthy answer is operational (exit 2).
    const code = e instanceof MapApiError ? (e.code || 'ERROR') : 'ERROR';
    return fail(json, 2, { code, status: e?.status ?? null, error: e?.message || String(e) });
  }

  // Evidence verification was requested and FAILED -> the result is untrustworthy.
  const verifyFailed = result.verify ? !(result.verify.verified ?? result.verify.ok) : false;

  if (json) {
    process.stdout.write(JSON.stringify({
      ok: result.gate.pass && !verifyFailed,
      exitCode: verifyFailed ? 1 : (result.gate.pass ? 0 : 1),
      tablePairId,
      runId: result.runId,
      deduplicated: result.deduplicated,
      waited: result.waited,
      status: result.run?.status ?? null,
      verdict: result.verdict,
      evidenceHash: result.evidenceHash,
      gate: result.gate,
      verify: result.verify,
      run: result.run,
    }, null, 2) + '\n');
  } else {
    printHuman(result, { tablePairId });
  }

  if (verifyFailed) process.exit(1);
  process.exit(result.gate.pass ? 0 : 1);
}

main().catch((e) => {
  process.stderr.write(`\n  map-verify: unexpected error: ${e?.message || e}\n`);
  process.exit(2);
});

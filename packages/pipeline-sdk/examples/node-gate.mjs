// examples/node-gate.mjs
//
// Drive a Migration Assurance Platform (MAP) verification programmatically with
// @map/pipeline-sdk (instead of the CLI) and gate on the DETERMINISTIC verdict.
// Useful inside a Node-based pipeline step or a custom orchestrator task.
//
//   node examples/node-gate.mjs
//
// The SDK is a thin client over the MAP HTTP API: it triggers a run, awaits the
// terminal verdict, optionally re-verifies the signed evidence (offline, via the
// engine's own public verifier), and returns a go/no-go gate. It NEVER computes
// a verdict, count, hash, or evidence object — every value below is read
// authoritatively from the server exactly as the engine produced it.

import { createClient } from '@map/pipeline-sdk';

const client = createClient({
  baseUrl: process.env.MAP_API_URL || 'https://map.example.com',
  token: process.env.MAP_API_TOKEN,            // a scoped API key (run:create, run:read, evidence:read)
  // workspaceId: process.env.MAP_WORKSPACE_ID, // only needed for a session token; an API key carries its workspace
});

// Use your orchestrator's stable run id so a retry is exactly-once.
const idempotencyKey = `node-${process.env.CI_RUN_ID || Date.now()}`;

const result = await client.runAndGate({
  tablePairId: process.env.MAP_TABLE_PAIR || 'tp_orders',
  idempotencyKey,
  failOn: 'fail',          // 'none' | 'fail' (default) | 'warn'
  wait: true,              // await the terminal verdict
  verifyOffline: true,     // zero-trust local re-verification of the signed evidence
});

console.log(JSON.stringify({
  runId: result.runId,
  deduplicated: result.deduplicated,   // true if a retry replayed an existing run
  verdict: result.verdict,             // authoritative engine verdict
  evidenceHash: result.evidenceHash,   // authoritative evidence hash
  evidenceValid: result.verify ? (result.verify.verified ?? result.verify.ok) : null,
  gate: result.gate,                   // { pass, failOn, verdict, reason }
}, null, 2));

// Map the gate to a process exit code your pipeline can act on.
const evidenceFailed = result.verify ? !(result.verify.verified ?? result.verify.ok) : false;
process.exit(evidenceFailed ? 1 : (result.gate.pass ? 0 : 1));

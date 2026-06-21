# @map/pipeline-sdk

A dependency-light client for driving **Migration Assurance Platform (MAP)**
verifications from a pipeline — a CI step, an Airflow operator, a dbt hook, a
Databricks task, or any Node program. It does one job: **trigger a run, await its
deterministic verdict, fetch or verify the signed evidence, and decide go/no-go.**

It is a thin wrapper over the MAP HTTP API. It **never forks the engine** and
never computes a verdict, count, hash, or evidence object — every value it reports
is read authoritatively from the server, exactly as the deterministic engine
produced it. Transport is Node's global `fetch` (Node ≥ 18); there are no runtime
dependencies. Offline verification lazily reuses the engine's *public* signature
verifier (the same function the `verify-evidence` CLI uses), so a zero-trust check
re-implements no crypto.

## Install

Inside this monorepo it is a workspace and the `map-verify` bin is available after
`npm ci`. In your own project, install it from your registry:

```bash
npm install @map/pipeline-sdk
```

## CLI: `map-verify`

```bash
map-verify --table-pair tp_orders \
  --idempotency-key "$CI_RUN_ID" \
  --base-url https://map.example.com \
  --token "$MAP_API_TOKEN" \
  --fail-on fail \
  --verify-offline
```

Most options fall back to environment variables so a pipeline sets them once:

| Flag | Env | Default | Meaning |
|------|-----|---------|---------|
| `--base-url` | `MAP_API_URL` | `http://localhost:4000` | MAP API base URL |
| `--token` | `MAP_API_TOKEN` | — | bearer token or scoped API key |
| `--workspace` | `MAP_WORKSPACE_ID` | — | `X-Workspace-Id` (session tokens; not API keys) |
| `--table-pair` | `MAP_TABLE_PAIR` | — | the migration to verify (**required**) |
| `--idempotency-key` | `MAP_IDEMPOTENCY_KEY` | — | dedup key so a retry is exactly-once |
| `--engine` | — | server default | `in-memory` \| `streaming` |
| `--fail-on` | — | `fail` | `none` \| `fail` \| `warn` |
| `--wait` / `--no-wait` | — | wait | await the terminal verdict |
| `--timeout <ms>` | — | `600000` | await timeout |
| `--interval <ms>` | — | `2000` | poll interval |
| `--verify` | — | off | server-side re-verify (hash + signature) |
| `--verify-offline` | — | off | zero-trust local verify via the engine's public surface |
| `--json` | — | off | machine-readable output |

### Exit codes (the gate)

| Exit | Meaning |
|------|---------|
| `0` | the run completed and its verdict **satisfies** the policy (and, if asked, evidence verified) → proceed |
| `1` | the run completed but its verdict **violates** the policy, **or** evidence **failed** verification → block |
| `2` | operational error: bad args, auth/network failure, or a timeout → block (no trustworthy answer) |

## SDK

```js
import { createClient } from '@map/pipeline-sdk';

const client = createClient({
  baseUrl: process.env.MAP_API_URL,
  token: process.env.MAP_API_TOKEN,   // a scoped API key carries its own workspace
});

const result = await client.runAndGate({
  tablePairId: 'tp_orders',
  idempotencyKey: process.env.CI_RUN_ID,  // retry-stable -> exactly-once
  failOn: 'fail',
  wait: true,
  verifyOffline: true,
});

// result: { run, runId, deduplicated, waited, verdict, evidenceHash, gate, verify }
//   verdict / evidenceHash : authoritative engine outputs
//   deduplicated           : true if a retry replayed an existing run
//   gate                   : { pass, failOn, verdict, reason }
if (!result.gate.pass) process.exit(1);
```

### Client methods

- `triggerRun({ tablePairId, idempotencyKey?, engine? })` → `{ run, status, deduplicated }`
- `awaitRun(runId, { timeoutMs?, intervalMs?, signal? })` → the terminal run (throws `MapApiError` `TIMEOUT`)
- `getRun(runId)`, `getEvidence(runId)`, `getSignature(runId)`, `getSigningKeys()`
- `verify(runId)` — server-side re-verification
- `verifyEvidenceOffline(runId)` — zero-trust local verification via the engine's public verifier (throws `NO_ENGINE` if `@map/verification-engine` is absent)
- `runAndGate({ … })` — the one-call trigger → await → (verify) → gate above

Also exported: `evaluateGate(verdict, failOn)`, `normalizeFailOn(value)`, `FAIL_ON`,
and the typed `MapApiError` (`{ status, code, body }`) so callers can tell an
operational failure from a gate decision.

## Idempotency

Pass your orchestrator's native run id as the idempotency key. A retried trigger
with the same key **replays the existing run** rather than starting a duplicate;
the CLI/SDK surface this as `deduplicated: true` (HTTP `200` + `Idempotent-Replayed`),
versus a fresh `202`. The server holds a key for `MAP_IDEMPOTENCY_WINDOW_MS`
(default 24h): within the window the same key always returns the same run; after
it the key is released and the next trigger starts a fresh run. The original run
is always retained, and the key is operational metadata only — it never affects a
count, hash, verdict, or the signed evidence.

## Examples

See [`examples/`](./examples) for GitHub Actions, Airflow, dbt, Databricks, and a
programmatic Node gate — each with the idempotency-key choice appropriate to that
runtime.

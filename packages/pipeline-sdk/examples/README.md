# Pipeline trigger examples

Thin, copy-pasteable ways to run a **MAP verification** from CI and orchestrators
and gate a pipeline on the **deterministic** verdict. Each example shells out to
the `map-verify` CLI (or, for Node, calls the SDK). The engine runs server-side —
none of these compute a verdict, count, hash, or evidence object themselves.

| File | Runtime | Idempotency key (stable across retries?) |
|------|---------|------------------------------------------|
| `github-actions.yml` | GitHub Actions | `gh-<run_id>-<run_attempt>` — dedups in-attempt retries; a deliberate re-run starts fresh |
| `airflow_dag.py` | Apache Airflow | `airflow-<dag_id>-<task_id>-<run_id>` — `{{ run_id }}` is stable across Airflow's task retries |
| `dbt_verify.sh` | dbt (post-build hook) | `dbt-<DBT_INVOCATION_ID>` — unique per invocation; pass the orchestrator's run id for cross-retry exactly-once |
| `databricks_task.py` | Databricks Workflows | `databricks-<job.run_id>` — stable across a task's retries; a Repair run is a new id |
| `node-gate.mjs` | Node (programmatic SDK) | your orchestrator's stable run id |

## The two ideas every example uses

**1. Idempotency-keyed triggering = exactly-once under retries.** Pass your
orchestrator's native run id as the idempotency key. A retried task with the same
key **replays the existing run** (HTTP `200` + `Idempotent-Replayed: true`)
instead of starting a duplicate (a fresh trigger is `202`). Choose a key that is
*stable across the retries you want to deduplicate* — see the table above; the
nuances differ per runtime and each file documents its own.

The server keeps a key "held" for `MAP_IDEMPOTENCY_WINDOW_MS` (default 24h). Within
the window the same key always returns the same run; after it, the key is released
and the next trigger starts a fresh run. The original run is always retained.

**2. The exit code is the gate.**

| Exit | Meaning | Pipeline action |
|------|---------|-----------------|
| `0` | verdict satisfies `--fail-on` (and evidence verified, if requested) | proceed |
| `1` | verdict **violates** the policy, or evidence **failed** verification | **block** |
| `2` | operational error: bad args, auth/network failure, or timeout | **block** (no trustworthy answer) |

`--fail-on` selects the policy: `none` (never block on verdict), `fail` (block on
`FAIL`/`ERROR`, the default), or `warn` (block on `WARN` too).

## Connection settings (all examples)

Set these in the environment (a secret store in CI/orchestrators):

- `MAP_API_URL` — the MAP API base URL, e.g. `https://map.example.com`.
- `MAP_API_TOKEN` — a **scoped API key** with `run:create`, `run:read`,
  `evidence:read` (an API key carries its own workspace, so no workspace id is
  needed). A user/session token works too, but then also set `MAP_WORKSPACE_ID`.
- `MAP_TABLE_PAIR` — the table pair (migration) to verify, e.g. `tp_orders`.

These are **examples for other runtimes** and are intentionally not part of the
package's test suite. The CLI and SDK they call are covered by the package tests.

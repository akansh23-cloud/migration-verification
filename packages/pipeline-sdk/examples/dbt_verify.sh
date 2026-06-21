#!/usr/bin/env bash
# examples/dbt_verify.sh
#
# Run a Migration Assurance Platform (MAP) verification AFTER a dbt build and
# gate the pipeline on the DETERMINISTIC verdict. Wire it in right after your
# `dbt build` / `dbt run` step:
#
#   dbt build && ./dbt_verify.sh
#
# The engine runs server-side; this is the thin `map-verify` CLI (from
# @map/pipeline-sdk). Its exit code IS the gate, so a non-zero exit here fails
# the surrounding job:
#   0  verdict satisfies the policy (and evidence verified) -> continue
#   1  verdict violates the policy, or evidence failed verification -> BLOCK
#   2  operational error (auth / network / timeout) -> BLOCK (no trustworthy answer)
#
# Idempotency key:
#   By default we use dbt's own DBT_INVOCATION_ID, which is unique per dbt
#   invocation. That makes the verification exactly-once if this hook somehow
#   fires more than once within a SINGLE dbt invocation.
#
#   IMPORTANT: if your ORCHESTRATOR retries the whole dbt step, dbt generates a
#   NEW invocation id, so a retry would start a FRESH verification rather than
#   replaying. If you want exactly-once across orchestrator retries, pass the
#   orchestrator's stable run id instead, e.g.:
#       export MAP_IDEMPOTENCY_KEY="airflow-${AIRFLOW_CTX_DAG_RUN_ID}"
#   (set MAP_IDEMPOTENCY_KEY before calling this script and it takes precedence).

set -euo pipefail

# Connection + target (override via the environment; a scoped API key needs
# run:create, run:read, evidence:read).
: "${MAP_API_URL:?set MAP_API_URL, e.g. https://map.example.com}"
: "${MAP_API_TOKEN:?set MAP_API_TOKEN to a scoped MAP API key}"
: "${MAP_TABLE_PAIR:?set MAP_TABLE_PAIR, e.g. tp_orders}"

# Prefer an explicitly provided MAP_IDEMPOTENCY_KEY; otherwise derive one from
# the dbt invocation id (falling back to a timestamp if dbt didn't set it).
IDEMPOTENCY_KEY="${MAP_IDEMPOTENCY_KEY:-dbt-${DBT_INVOCATION_ID:-$(date +%s)}}"

exec map-verify \
  --idempotency-key "${IDEMPOTENCY_KEY}" \
  --fail-on fail \
  --verify-offline

# examples/airflow_dag.py
#
# Trigger a Migration Assurance Platform (MAP) verification from Airflow and gate
# the DAG on the DETERMINISTIC verdict. Two equivalent patterns are shown; pick
# one. Both shell out to the `map-verify` CLI (from @map/pipeline-sdk) — the
# engine runs server-side, so Airflow needs no MAP/engine Python dependency, only
# Node and the CLI on PATH (or an image that bundles it).
#
# Idempotency: the key is the Airflow RUN ID (`{{ run_id }}`), which is stable
# across Airflow's automatic task retries within the same DAG run. So a retried
# task replays the existing run (exactly-once) instead of starting a duplicate.
# It is combined with the dag_id/task_id so multiple verify tasks don't collide.
#
# The task's exit code is the gate: map-verify exits 1 when the verdict violates
# the policy (or evidence fails verification), which fails the Airflow task; it
# exits 2 on an operational error (auth/network/timeout). Set the connection
# details via Airflow Variables/Connections or the task environment.

from __future__ import annotations

import os
import subprocess
from datetime import datetime

from airflow import DAG
from airflow.operators.bash import BashOperator
from airflow.operators.python import PythonOperator

# A scoped API key (run:create, run:read, evidence:read) and the table pair to
# verify. Prefer Airflow Variables / a Connection / a Secrets Backend over
# hard-coding. These flow to the CLI as MAP_* environment variables.
MAP_ENV = {
    "MAP_API_URL": os.environ.get("MAP_API_URL", "https://map.example.com"),
    "MAP_API_TOKEN": os.environ.get("MAP_API_TOKEN", ""),
    "MAP_TABLE_PAIR": os.environ.get("MAP_TABLE_PAIR", "tp_orders"),
}

# Stable across task retries within a DAG run; unique per verify task.
IDEMPOTENCY_KEY = "airflow-{{ dag.dag_id }}-{{ task.task_id }}-{{ run_id }}"

with DAG(
    dag_id="verify_migration",
    start_date=datetime(2026, 1, 1),
    schedule=None,
    catchup=False,
    default_args={"retries": 2},  # retries reuse {{ run_id }} -> exactly-once
) as dag:

    # --- Pattern A: BashOperator (simplest) --------------------------------
    verify_bash = BashOperator(
        task_id="verify_migration_bash",
        env=MAP_ENV,
        append_env=True,
        bash_command=(
            "map-verify "
            f'--idempotency-key "{IDEMPOTENCY_KEY}" '
            "--fail-on fail "
            "--verify-offline"
        ),
    )

    # --- Pattern B: PythonOperator (templated key + explicit exit handling) -
    def run_map_verify(**context):
        key = context["templates_dict"]["idempotency_key"]
        result = subprocess.run(
            [
                "map-verify",
                "--idempotency-key", key,
                "--fail-on", "fail",
                "--verify-offline",
                "--json",
            ],
            env={**os.environ, **MAP_ENV},
            capture_output=True,
            text=True,
        )
        print(result.stdout or result.stderr)
        # 0 = gate pass; 1 = gate fail / evidence invalid; 2 = operational error.
        if result.returncode != 0:
            raise RuntimeError(f"MAP verification gate failed (exit {result.returncode})")

    verify_python = PythonOperator(
        task_id="verify_migration_python",
        python_callable=run_map_verify,
        templates_dict={"idempotency_key": IDEMPOTENCY_KEY},
    )

    # Run whichever you keep; shown here as independent demonstrations.
    verify_bash
    verify_python

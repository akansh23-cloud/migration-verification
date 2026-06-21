# examples/databricks_task.py
#
# A Databricks Workflows Python task that runs a Migration Assurance Platform
# (MAP) verification and gates the job on the DETERMINISTIC verdict. Add it as a
# task in a Databricks Job, after the task(s) that perform the migration.
#
# The engine runs server-side; this task is the thin `map-verify` CLI (from
# @map/pipeline-sdk). Make Node + the CLI available on the cluster (e.g. an init
# script that runs `npm i -g @map/pipeline-sdk`, or a container image that
# bundles it). Raising on a non-zero exit fails the task, which fails the job.
#
# Idempotency: pass the Databricks job RUN ID as the key. It is stable across a
# task's automatic retries within the same run, so a retried task replays the
# existing run (exactly-once). Provide it as a task parameter using the dynamic
# value reference, then read it from the widget:
#
#   In the task's Parameters, add:   run_id = {{job.run_id}}
#   (a "Repair run" creates a NEW run_id -> a fresh verification, by design.)
#
# Configure the connection via cluster env vars or a secret scope:
#   MAP_API_URL, MAP_API_TOKEN (a scoped API key: run:create, run:read,
#   evidence:read), MAP_TABLE_PAIR.

import os
import subprocess

# Read {{job.run_id}} passed in as a task parameter (widget). Falls back to the
# env var Databricks also exposes, then to a constant for local runs.
try:
    dbutils.widgets.text("run_id", "")          # noqa: F821  (provided by Databricks)
    job_run_id = dbutils.widgets.get("run_id")  # noqa: F821
except Exception:
    job_run_id = ""

job_run_id = job_run_id or os.environ.get("DATABRICKS_JOB_RUN_ID", "local")

env = {
    **os.environ,
    "MAP_API_URL": os.environ.get("MAP_API_URL", "https://map.example.com"),
    # MAP_API_TOKEN and MAP_TABLE_PAIR should come from a secret scope / job env.
    "MAP_TABLE_PAIR": os.environ.get("MAP_TABLE_PAIR", "tp_orders"),
}

result = subprocess.run(
    [
        "map-verify",
        "--idempotency-key", f"databricks-{job_run_id}",
        "--fail-on", "fail",
        "--verify-offline",
        "--json",
    ],
    env=env,
    capture_output=True,
    text=True,
)

print(result.stdout or result.stderr)

# Exit codes: 0 gate pass · 1 gate fail / evidence invalid · 2 operational error.
if result.returncode != 0:
    raise RuntimeError(f"MAP verification gate failed (exit {result.returncode})")

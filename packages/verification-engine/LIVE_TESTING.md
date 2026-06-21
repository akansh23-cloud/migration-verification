# Running against a live warehouse

This proves the connectors and the streaming engine work end-to-end against your
own Snowflake or Databricks — without anyone but you ever touching credentials.

## Credential safety

- Connection files hold secrets. Copy a template to `conn.json` (which
  `.gitignore` already excludes) and fill it in. Nothing is hard-coded.
- The harness makes **no network calls of its own**. The only outbound traffic
  is your chosen driver talking to your warehouse; there is no telemetry, no
  phone-home, no third party. (`snowflake-sdk` / `@databricks/sql` are optional
  dependencies you install yourself.)
- Run it from inside your own network/VPC like any other data job.

## 1. Install the driver

Each live warehouse needs its own driver — an **optional** dependency you install
only when you run against that engine. The set is explicit: every profile is
declared in `packages/verification-engine/package.json` under `driverProfiles`,
and one command installs any of them.

```bash
npm run drivers snowflake      # snowflake-sdk
npm run drivers databricks     # @databricks/sql
npm run drivers oracle         # oracledb       (+ Oracle Instant Client)
npm run drivers sqlserver      # mssql
npm run drivers db2            # ibm_db         (+ Db2 client libraries)
npm run drivers odbc           # odbc           (+ unixODBC + a vendor driver)
npm run drivers all            # everything
npm run drivers oracle --dry-run   # show what would install, do nothing
```

Profiles that need system libraries (Oracle, Db2, ODBC) print the prerequisite
when you install them. snowflake-sdk also ships as an `optionalDependency`, so
live Snowflake works without a separate install.

## 2. Fill in a connection file

```bash
cp examples/connection.snowflake.example.json conn.json   # then edit conn.json
# or
cp examples/connection.databricks.example.json conn.json
```

Snowflake uses standard `snowflake-sdk` connect options (swap `password` for
`authenticator` / key-pair fields if you use SSO or key-pair auth). Databricks
needs `host`, the SQL-warehouse `path`, and a personal access `token`.

## 3. Self-test: prove connectivity with zero side effects

Reconcile any keyed table **against itself**. It reads only, writes nothing, and
must come back `PASS` — which proves auth, streaming, key ordering, the type
mapping, and the engine are all wired up correctly against your warehouse.

```bash
node bin/reconcile.js \
  --connector snowflake \
  --connection conn.json \
  --self-test \
  --source-table ANALYTICS.PUBLIC.ACCOUNTS \
  --types types.json \
  --key account_id
```

Expected tail:

```
  ✓ LIVE SELF-TEST PASSED — connector, streaming, key ordering, and engine all work end-to-end.
```

If it fails, the usual causes are a key that isn't unique (duplicate keys make
the row order ambiguous) or a column/type mapping in `types.json` that doesn't
match the table. The message says which to check.

## 4. Real reconciliation: a pre/post migration pair

Point it at the legacy-source table and its migrated target. Reuse the type map
the assessment agent already produced if you have it (`--assessment
assessment.json` instead of `--types`).

```bash
node bin/reconcile.js \
  --connector databricks \
  --connection conn.json \
  --source-table legacy.dbo.accounts \
  --target-table lakehouse.core.accounts \
  --types types.json \
  --key account_id \
  --label "accounts" \
  --out out
```

The streaming merge-join holds no row map, so table size is bounded by the
warehouse, not by memory. Above `--full-diff-threshold` rows it samples
deterministically (both sides pick the same rows); pass `--target-sample-rows`
and `--modulus` to shape that, or raise the threshold for full coverage. The run
writes `out/reconciliation.json` and `out/report.html`, and — because diagnosis
is on — tells you not just whether the migration matched but, where it didn't,
exactly how it's broken and how much each divergence matters.

## A note on concurrency

The merge-join pulls the source and target streams at the same time, so the CLI
opens an independent connection for each side. That's intentional: it sidesteps
any "two open cursors on one session" limitation in the underlying driver.

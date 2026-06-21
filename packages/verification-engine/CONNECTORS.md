# Connectors — supporting more legacy tools

The engine never talks to a database. It consumes a **RowSource** (`columns()` +
`rows()`), and the only database-specific object is a **connector** with a tiny
surface. Adding a legacy source = implement that surface and register it. The
reconciler, hashing, evidence, signing, and audit log are untouched.

## The two seams

```
                       sqlSource(connector, spec)
  connector  ───────────────────────────────────────►  RowSource  ──►  engine
  { query, count?, close }      (builds ORDER BY)        { columns, rows }
```

**Connector contract** (the whole thing):

```js
{
  async *query(sqlText) { /* yield plain row objects, keyed by column name */ },
  async count(table, where) { /* optional: cheap COUNT(*) for the sample plan */ },
  async close() { /* release the connection */ },
}
```

`query` must yield rows **lazily** (an async generator / object-mode stream) so a
billion-row table streams in constant memory through the merge-join. Column-name
casing is normalised by `makeRowTransform` (warehouses disagree — Snowflake
upper-cases, Spark lower-cases); pass `{ lowerCaseColumns: true }` (default) or a
custom `rowTransform`.

## Add a legacy source in 4 edits (+1 optional)

1. **Write the connector** — `packages/verification-engine/src/connectors/<db>.js`.
   Lazy-import the driver (`await import('<driver>')`) so it stays an **optional
   dependency**; throw a clear `npm install <driver>` message if it's missing.
   Model it on `oracle.js` / `mssql.js` / `db2.js` / `odbc.js`.
2. **Export it** — add to `packages/verification-engine/index.js`.
3. **Register it** — add `type -> factory` to the `REGISTRY` map in
   `apps/api/src/connectors.js`.
4. **Declare the type** — add it to `LIVE_TYPES` (and `CONNECTION_TYPES`) in
   `packages/shared/index.js`. This makes `isLiveType()` route it through the
   live path, makes the `/api/connection-profiles` route accept it (the route
   derives its allow-list from `LIVE_TYPES`), **and** makes it appear in the web
   "create table pair" dropdown automatically — the form reads `CONNECTION_TYPES`
   from `@map/shared`, so there is no separate UI edit to make. Set `ready:true`
   only once step 3 wires a real factory; otherwise it shows as "not enabled".
5. **(optional)** Any bespoke UI beyond the auto-populated dropdown.

Credentials need nothing new: a **connection profile** already envelope-encrypts
arbitrary connection fields at rest (`crypto.js`), and the worker decrypts them
only to open the connection. Whatever keys your driver wants (`host`, `port`,
`user`, `password`, `connectionString`, `dsn`, wallet paths, …) are passed
straight through and never returned by any API response.

Shipped now and wired live: `snowflake` (snowflake-sdk), `databricks`
(@databricks/sql), `oracle` (oracledb), `sqlserver`/`mssql` (mssql/tedious),
`db2` (ibm_db; z/OS via Db2 Connect), `odbc` (generic), `postgres`/`postgresql`
(pg + pg-cursor), `redshift` (the Postgres wire protocol — same connector,
Redshift endpoint), `bigquery` (@google-cloud/bigquery), and `iceberg` / `delta`
(lakehouse table formats read through a **Trino** engine via trino-client). Each
driver is an optional dependency installed on demand via a driver profile —
`npm run drivers <snowflake|databricks|oracle|sqlserver|db2|odbc|postgres|bigquery|lakehouse|all>`
(the `postgres` profile also serves `redshift`; the `lakehouse` profile serves
both `iceberg` and `delta`).

### Iceberg & Delta are table *formats*, not endpoints

A lakehouse table format is an open Parquet+metadata layout in object storage,
not a server you connect to — it is read **through a query engine**. So the
`iceberg`/`delta` connectors target an engine that exposes the catalog over SQL;
the shipped path is **Trino** (first-class Iceberg + Delta connectors, pure-Node
client, no ODBC driver manager). You also already reach these formats through the
**existing** connectors when they sit behind those engines: Databricks Unity
Catalog → the `databricks` connector; Snowflake-managed / external Iceberg →
`snowflake`; Athena / Dremio / Presto → `odbc` (DSN). Point the connector at
`catalog.schema.table` and pass the engine endpoint (`server`, `catalog`,
`schema`, `auth`); the connector rewrites no SQL.

## ODBC is the multiplier

Don't write N drivers. **One ODBC connector reaches the whole legacy ecosystem** —
Sybase ASE / SAP IQ, Informix, Teradata, Netezza/PureData, Greenplum, Vertica,
SAP HANA, Progress, even MySQL/Oracle/SQL Server — by pointing at a DSN or
connection string:

```json
{ "type": "odbc", "connectionString": "DSN=teradata_prod;UID=svc;PWD=…",
  "sessionSql": "SET SESSION COLLATION ASCII", "table": "FIN.LEDGER" }
```

Write a native connector only when you need driver-specific streaming, precision,
or auth that ODBC can't express well (e.g. Oracle NUMBER precision, Databricks
cloud-fetch).

## The one thing that actually bites: ordering / collation

The streaming merge-join advances two **key-sorted** streams in lockstep. It needs
text keys in **binary/codepoint** order and numeric keys **numerically**
(`keyorder.js`). It is **fail-loud about disorder**: as it consumes each side it
compares every row's key to the previous one, and if a stream arrives out of
order it counts the violations (`outOfOrder`) and forces the run to **`FAIL`** —
it never emits a wrong `PASS`. A collation mismatch therefore shows up as a
deterministic FAIL with `outOfOrder > 0` recorded in the evidence, not silent
corruption. Two ways to satisfy it:

| Engine | Default text order | Make `ORDER BY` binary | If you can't |
| --- | --- | --- | --- |
| Databricks / Spark | binary (UTF-8) | already correct | — |
| Snowflake | binary | already correct | — |
| PostgreSQL | usually `C`/binary | `COLLATE "C"` | `clientSort` |
| **Amazon Redshift** | server/column collation (no per-column `COLLATE "C"`) | ASCII keys are already binary | `clientSort` (the safe default) |
| **Google BigQuery** | code point (binary) | already correct | `clientSort` if a column uses a CI collation |
| **Iceberg / Delta via Trino** | `VARCHAR` by code point (binary) | already correct | `clientSort` if the catalog applies a different collation |
| **Oracle** | NLS-dependent | session `NLS_SORT=BINARY NLS_COMP=BINARY` (the connector sets this) | `clientSort` |
| **SQL Server** | column collation, often **CI/AI** | key column in a `…_BIN2` collation | `clientSort` |
| **Db2 LUW** | database collation | DB collation `IDENTITY` | `clientSort` |
| **Db2 z/OS** | **EBCDIC** | binary collation | `clientSort` |
| **Sybase / Teradata** | server sort order | binary collation / `SET SESSION COLLATION ASCII` | `clientSort` |

**`clientSort` is the universal escape hatch.** Set it on the table-pair side
descriptor, or on `rules` to apply to every live side:

```json
{ "type": "db2", "table": "FIN.LEDGER", "clientSort": true,
  "connectionProfileId": "cp_…" }
```

The worker pulls that side **without an `ORDER BY`** and the run uses the
order-independent in-memory engine, which keys both sides in canonical order
itself — correct for **any** collation. The verdict, counts, and `evidenceHash`
are identical to a sorted streaming run; the only cost is that the materialised
side is held in memory (so prefer real binary ordering for the truly huge side
and `clientSort` the smaller/legacy side). In the web console it's the
**"Client-side sort (collation-safe)"** checkbox. Implemented and tested in
`apps/api/test/clientsort.test.js` (hostile-collation → correct PASS with no
`ORDER BY` pushed; same engine without `clientSort` → fail-loud; reproducible
`evidenceHash`).

## Scaling a live run: partitioned execution + pushdown

For a very large live table the connector is driven in two engine-level ways that
need nothing connector-specific beyond the contract above:

- **Pushdown pre-gate.** Before streaming rows, the engine can ask each side one
  aggregate query (`COUNT(*)`, per-column `SUM`/`MIN`/`MAX`) built by
  `aggregateGateSQL` and run through the **same `connector.query()`**. A
  difference is a fast, true `FAIL`; a match is advisory only and never replaces
  the hashed row-level diff (a warehouse can't reproduce the engine's value-set
  fingerprints), so it stays **out of the `evidenceHash`**. `connector.count()`
  also seeds the deterministic sample plan.
- **Partitioned streaming.** The key space is split into ranges; each partition is
  a sorted, range-filtered `SELECT` (`WHERE <key> >= lo AND <key> < hi ORDER BY
  <key>`, built by `rangePredicateSQL`) pulled through the connector **independently
  and in parallel**, each in constant memory. The per-partition results merge into
  one whose `evidenceHash` is **byte-identical to a single pass** (the engine test
  suite enforces this). Because the ranges are contiguous in the engine's key
  order and the sample plan is computed from the global row count, the merge
  reproduces the single-pass result exactly — including exemplar order and under
  sampling. The same collation rule applies per partition: the range `SELECT` must
  emit binary-ordered keys (or use `clientSort`).

## Legacy *ETL* tools (Ab Initio, Informatica, DataStage, SSIS)

These aren't queryable row sources — they *produce* the target. Two integration
shapes, both already supported:

- **Verify their output.** Point a table pair at the ETL's source and target
  **tables** (any connector above) and reconcile — the platform proves the tool
  landed the data correctly, with an audit-grade evidence bundle.
- **Ingest their extract.** If the tool emits a flat reconciliation/control
  extract, drop it in as a `csv`/`jsonl` source (the file RowSource) and
  reconcile against the live target. No connector needed.

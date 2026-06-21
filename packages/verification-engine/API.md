# `@map/verification-engine` — Public API surface

This document **freezes** the public surface of the deterministic verification
engine: the exports, constants, file names, and wire schemas that external
consumers and the **offline evidence verifier** may rely on. Everything not
listed under **Stable / public** is **internal / unstable** and may change in any
release without notice — do not import or pin it from outside this package.

The contract is enforced by tests:

- `test/public-api-surface.test.js` — every name in **Stable / public** is
  actually exported by `index.js` with the right type, **and** is named in this
  file (so the docs and the code cannot silently drift).
- `test/import-isolation.test.js` — the engine's *module-load* import graph
  contains **zero** cloud/app/warehouse dependencies (proves the surface runs
  standalone; see [Zero-dependency guarantee](#zero-dependency-guarantee)).
- `test/standalone-cli.test.js` — `bin/reconcile.js` and `bin/verify-evidence.js`
  run end-to-end using only the engine workspace and Node built-ins.

> **The determinism invariant is part of this contract.** No language model,
> heuristic, or non-deterministic input is ever in the path that produces a
> count, a hash, a verdict, or an evidence object. Identical inputs always
> produce an identical `evidenceHash`. A model may only ever phrase prose
> *around* this output — never alter a number, a hash, or a verdict.

---

## Package entry points

| Specifier                            | What it is                                                            | Status |
| ------------------------------------ | --------------------------------------------------------------------- | ------ |
| `@map/verification-engine`           | The main entry (`index.js`) — everything in **Stable / public** below. | Stable |
| `@map/verification-engine/report`    | `renderReport(result) -> htmlString`. Renders a self-contained HTML report from an engine result. | Stable existence; HTML layout/markup is **unstable**. |
| `bin/reconcile`                      | CLI that reconciles a source/target pair and writes an evidence bundle. | Stable (flags, exit codes, bundle layout). |
| `bin/verify-evidence`                | Standalone, offline bundle verifier (no service/network/DB). | Stable (flags, exit codes, JSON shape). |

---

## Stable / public

### 1. Versioning

| Export          | Type   | Contract |
| --------------- | ------ | -------- |
| `ENGINE_VERSION` | `string` | The engine's semantic version, sourced from `package.json`. Travels into every `manifest.json` (`engineVersion`) so evidence records the engine that produced it. |

### 2. Reconciliation — orchestration & engines

| Export                | Signature | Contract |
| --------------------- | --------- | -------- |
| `runReconciliation`   | `async ({ source, target, keyColumns?, rules?, outputDir, runId?, engine? }) => Result` | Primary programmatic entry. Runs a full reconciliation and writes the [evidence bundle](#evidence-bundle-on-disk). `source`/`target` are a `RowSource` or a serialisable descriptor (`{ type:'csv'\|'jsonl'\|'file'\|'array', ... }`). `engine` is `'in-memory'` (default) or `'streaming'`. Returns the [flat result shape](#runreconciliation-result-shape). |
| `reconcile`           | `(source, target, options) => Promise<EngineResult>` | The in-memory engine: row-count + aggregate reconciliation, keyed full-row hashing with deterministic sampling, tolerance compares, content hashing, schema-drift, assertions, and the diagnosis taxonomy. The authoritative engine result is hashed into evidence. |
| `mergeJoinReconcile`  | `(source, target, options) => Promise<EngineResult>` | The constant-memory streaming engine. Requires key-sorted inputs (a live `sqlSource` emits `ORDER BY <key>`; file/array sources are sorted first). Same result contract as `reconcile`. |
| `partitionedReconcile`| `(source, target, options) => Promise<EngineResult>` | Splits a reconciliation into key/range partitions and merges the partial results. **Guarantee:** `evidenceHash(partitionedReconcile(...)) === evidenceHash(single-pass reconcile(...))` for the same inputs — partitioning is an execution strategy, never a different verdict. |

#### `runReconciliation` result shape

A flat, stable object (the engine-owned `result` is attached under `result` for
advanced consumers):

```
{
  runId, verdict,                       // 'PASS' | 'WARN' | 'FAIL' (engine-owned)
  sourceRowCount, targetRowCount,
  matchedRows, mismatchedRows, missingRows, extraRows,
  aggregateFailures,
  findings,                             // derived from the engine result; never invented
  reportHtmlPath, evidenceJsonPath, manifestPath,
  evidenceHash, rulesHash,              // 'sha256:<hex>'
  engineVersion, startedAt, completedAt,
  result                                // the full, authoritative EngineResult
}
```

The keys `runId, verdict, sourceRowCount, targetRowCount, matchedRows,
mismatchedRows, missingRows, extraRows, aggregateFailures, findings,
reportHtmlPath, evidenceJsonPath, manifestPath, evidenceHash, rulesHash,
engineVersion, startedAt, completedAt, result` are part of the frozen surface.

> Any UI/export/aggregation **must read these authoritative totals** — never
> recompute or approximate counts from `findings` or row samples.

### 3. Evidence & offline verification

This is the auditor-facing contract. The engine **signs nothing** (signing needs
a private key and lives in the service); it computes the deterministic hash and
verifies signatures, so an auditor's recompute is byte-identical to the
engine's original computation — there is exactly one canonical hash.

| Export                    | Signature | Contract |
| ------------------------- | --------- | -------- |
| `evidenceHash`            | `(result) => 'sha256:<hex>'` | **The** canonical fingerprint of a reconciliation's *content*. Computed over a stable projection of the result with volatile fields (wall-clock timestamps, timing numbers) stripped and object keys sorted, so the same source/target/rules always yields the same hash. `verifyEvidenceSignature` and `bin/verify-evidence` recompute with this exact function. |
| `verifyEvidenceSignature` | `({ reconciliation, signature, trustedPublicKey?, trustedKeys? }) => VerifyResult` | Offline verification of a signed bundle: recomputes `evidenceHash(reconciliation)`, checks the signed hash matches, optionally pins trust, and verifies the Ed25519 signature. No service, network, DB, or secret — only the public key. Trust can be pinned two ways: `trustedPublicKey` (a single out-of-band key) or `trustedKeys` (a **keyset** for verifying across key rotation — a `{ keyId -> publicKey }` map, or the `GET /api/signing-key` response shape `{ keys: { keyId -> publicKey } }`; the key is selected by the bundle's `signature.keyId`, and an unknown keyId yields `keyTrusted:false`). `trustedPublicKey` wins if both are given. Returns the [verify result](#verify-result). |
| `publicKeyFromString`     | `(pem-or-base64-SPKI-DER) => KeyObject \| null` | Parse a public key given as a PEM string or base64 SPKI DER into a Node `KeyObject`. `null` if unusable. |
| `RECONCILIATION_FILE`     | `string` = `'reconciliation.json'` | The bundle file name holding the authoritative result. |
| `SIGNATURE_FILE`          | `string` = `'signature.json'` | The bundle file name holding the detached signature. |

#### Verify result

```
{
  ok: boolean,                  // true only if hash matches, signature valid, and (if pinned) key trusted
  reason: string | null,        // human-readable failure reason when ok === false
  recomputedHash: string,       // 'sha256:<hex>' recomputed from reconciliation.json
  signedHash: string | null,    // the hash carried in signature.json
  checks: { hasSignature, hashMatches, signatureValid, keyTrusted }   // all booleans
}
```

#### `signature.json` wire schema (the verifier's input contract)

Produced by the service's signer; consumed by `verifyEvidenceSignature` /
`bin/verify-evidence`. Frozen:

```
{
  "alg": "ed25519",
  "keyId": "…",
  "publicKey": "<base64 SPKI DER>",   // also accepts a PEM string
  "evidenceHash": "sha256:<hex>",     // the value that was signed (UTF-8 bytes of this string)
  "signature": "<base64>",
  "signedAt": "<ISO-8601>",
  "engineVersion": "…"                // optional
}
```

#### Key rotation (keyset verification)

`signature.json` stamps the `keyId` of the key that signed it. To verify bundles
that span a key rotation, an auditor pins a **keyset** — `{ keyId -> publicKey }`
— instead of a single key, and verification selects the key by the bundle's
`keyId`. So a bundle signed by a key that has since been rotated **out** of
active use still verifies, as long as its public half is still published. The
service publishes the active public key plus the full keyset at
`GET /api/signing-key` (`{ alg, keyId, publicKey, keys: { keyId -> publicKey } }`),
and the CLI accepts it via `--pubkeys` (see below). **Rotation never changes any
existing bundle's `evidenceHash`** — the hash is content-only and key-blind;
rotation only adds a verification key. Private keys are never published or
written into a bundle.

#### Evidence bundle on disk

`runReconciliation` writes `<outputDir>/<runId>/` and the CLI writes its `--out`
directory; both contain:

| File                  | What it is | Frozen? |
| --------------------- | ---------- | ------- |
| `reconciliation.json` | The full, canonical `EngineResult` (authoritative record; `RECONCILIATION_FILE`). | File name + role frozen; internal field layout is the engine's. |
| `report.html`         | Self-contained HTML report. | File name frozen; markup unstable. |
| `manifest.json`       | Run metadata + `evidenceHash` + `rulesHash` + `verdict` (see schema below). | **Schema frozen.** |
| `signature.json`      | Detached Ed25519 signature over `evidenceHash` (`SIGNATURE_FILE`; written by the service, not the engine). | **Schema frozen** (above). |

`manifest.json` (frozen schema):

```
{
  "schemaVersion": 1,
  "tool": "migration-assurance-platform/verification-engine",
  "runId": "…", "engineVersion": "…",
  "startedAt": "…", "completedAt": "…",
  "sourceName": "…|null", "targetName": "…|null",
  "keyColumns": ["…"] | null,
  "rulesHash": "sha256:<hex>",
  "evidenceHash": "sha256:<hex>",
  "verdict": "PASS|WARN|FAIL|ERROR"
}
```

### 4. Sources & the connector contract

| Export          | Signature | Contract |
| --------------- | --------- | -------- |
| `csvSource`     | `(path) => RowSource` | A `RowSource` over a CSV file. |
| `jsonlSource`   | `(path) => RowSource` | A `RowSource` over a JSON-lines file. |
| `arraySource`   | `(rows, columns?, name?) => RowSource` | An in-memory `RowSource` over an array of row objects. |
| `sourceFromPath`| `(path) => RowSource` | Pick a file `RowSource` by extension. |
| `sqlSource`     | `(connector, spec) => RowSource` | The production `RowSource` over a live SQL table. Builds a deterministic, key-sorted `SELECT <cols> FROM <table> [WHERE …] ORDER BY <key>` and streams rows through the `connector`. `spec`: `{ table, columns, key, where?, sampleExpr?, ordered?, name? }`. |
| `arrayConnector`| `(rows) => Connector` | A reference connector that ignores SQL and yields a fixed array as an async stream — the canonical example of the connector contract, used to exercise the streaming path with no database. |

#### The `RowSource` contract

The only surface the engine consumes for data:

```
RowSource = {
  name: string,
  columns(): string[],
  rows(): Iterable<Row> | AsyncIterable<Row>,   // Row = plain object keyed by column name
  sql?(): string                                // present on DB-backed sources; signals "already key-sorted"
}
```

#### The connector contract (frozen)

`sqlSource` accepts any object implementing this tiny, database-specific surface.
Implementing it is how new warehouses are supported — the engine
(`reconcile` / `mergeJoinReconcile`) never changes:

```
Connector = {
  query(sqlText: string): AsyncIterable<Row> | Iterable<Row>,   // Row = plain object keyed by column name
  count?(table: string, where?: string): Promise<number>,      // cheap COUNT(*) for the sample plan
  close?(): Promise<void>
}
```

Rules:
- `query` returns one plain object per row, keyed by **column name** (connectors
  normalise warehouse identifier casing; the default lower-cases).
- The engine consumes the iterable with `await it.next()`, so sync or async both
  work; streaming connectors must not fully buffer (the constant-memory
  merge-join depends on lazy pulls).
- `sqlSource` issues the `ORDER BY <key>` so the database order matches the
  engine's key order.

> The bundled `create<Warehouse>Connector` factories (Snowflake, Databricks,
> Oracle, SQL Server, Db2, ODBC, Postgres/Redshift, BigQuery, Iceberg/Delta) are
> exported and supported, but each lazily imports an **optional** driver and its
> per-driver connection options are integration details — treat the **connector
> contract above** and `sqlSource` as the frozen surface, not a specific
> factory's option bag.

---

## Internal / unstable — do not depend on from outside this package

Exported from `index.js` for the platform's own reuse ("one engine") but **not**
part of the frozen contract. Signatures, names, and behaviour may change without
notice:

- **Engine-run seam:** `buildSource`, `optionsFromRules`, `runEngine`,
  `writeArtifacts`.
- **Evidence/findings helpers:** `deriveFindings`, `buildManifest`,
  `evidenceProjection`, `rulesHash`, `stableStringify`.
  *(The `manifest.json` / `signature.json` schemas and the `evidenceHash`
  value are frozen as above; these helper functions are not.)*
- **Reporting:** `renderReport` (the HTML markup it emits is unstable).
- **Low-level engine internals:** `sortByKey`, `keyLabel`, `orderBySQL`,
  `CLASSES`, `SEVERITY`, `diffSchema`, `normalizeType`, `SCHEMA_DRIFT`,
  `evaluateAssertions`, `createAssertionEvaluator`, `normalizeAssertions`,
  `combineAggregateOutputs`, `mergeResults`, `rangePredicateSQL`, `splitRanges`,
  `aggregateGateSQL`, `pushdownAggregateGate`, `countPushdown`,
  `escalateVerdict`, `maxVerdict`.
- **Concrete connector factories** (`createSnowflakeConnector`,
  `createDatabricksConnector`, `createOracleConnector`, `createMssqlConnector`,
  `createDb2Connector`, `createOdbcConnector`, `createPostgresConnector`,
  `createRedshiftConnector`, `createBigQueryConnector`, `createIcebergConnector`,
  `createDeltaConnector`) — supported, but see the note above; the frozen piece
  is the connector contract, not a factory's options.
- Anything under `src/**` imported directly (bypassing `index.js`).

---

## Zero-dependency guarantee

The public surface runs with **no cloud, app, or warehouse dependency at module
load**. Loading `@map/verification-engine` (or the offline `verify-evidence`
CLI) pulls in only Node built-ins (`node:fs`, `node:path`, `node:crypto`,
`node:url`, `node:buffer`) and this package's own `src/**` — nothing from
`apps/*`, no `express`, no `pg` / `pg-cursor`, no `@electric-sql/pglite`, and no
live warehouse driver.

Every warehouse driver is an **optional** dependency, imported **lazily via a
call-time `import()` inside its connector factory** — so a plain install, the
file-reconciliation path, the offline verifier, and the whole test suite never
require a native build. You pay for a driver only when you actually reconcile
against that warehouse.

`test/import-isolation.test.js` enforces this: it records the engine's real
module-load resolution graph and fails if any forbidden specifier appears, and
it statically checks both CLI entrypoints. The gate trips the moment a cloud/app
dependency is introduced at load time.

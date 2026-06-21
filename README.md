# Migration Assurance Platform

**Prove your migration before you cut over.**

A data migration is only safe if the target actually matches the source. This
platform lets a migration team run **source-vs-target verification**, see exactly
what differs and how much it matters, and walk away with **audit-grade evidence**
they can attach to a cutover decision.

It is built around an existing **deterministic reconciliation engine**. Every
number you see — row counts, matched/mismatched/missing/extra, aggregate gate
results, the verdict, and the evidence hash — is computed by code. There is no
language model anywhere in the verification path.

> **Determinism is the product.** AI must never modify counts, hashes, verdicts,
> or evidence. A model may, at most, phrase prose *around* this output. It may
> never change a single value the engine produced. The same source, target, key
> columns, and rules always produce the same verdict and the same evidence hash.

---

## What it does

```
Create a project
  └─ define a table pair (source + target + key columns + optional column types)
       └─ run a verification               ← deterministic engine
            └─ store an evidence bundle     ← reconciliation.json · report.html · manifest.json
                 ├─ view the run result     ← verdict + row-level counts + evidence hash
                 ├─ view findings           ← severity · type · column · key · expected/actual
                 ├─ open the HTML report
                 └─ download the JSON evidence
```

A **verdict** is one of `PASS`, `WARN`, `FAIL`, or `ERROR`. A run that cannot
execute (for example, a live warehouse type that isn't enabled in this MVP) is
recorded as `ERROR` with a message — never as a silent pass.

---

## Architecture

A small npm-workspaces monorepo. The run queue is just a column in the metadata
DB, drained by a separate worker process — still no external services, so it
runs on a laptop with nothing but Node installed.

```
migration-assurance-platform/
├── package.json                  # workspaces + root scripts (dev / test / build / seed)
├── scripts/dev.mjs               # dependency-free launcher: API + web together
├── packages/
│   ├── verification-engine/      # the deterministic engine (UNCHANGED) + a packaged API
│   │   ├── src/…                 # reconcile, mergejoin, aggregate, diagnosis, report, …
│   │   ├── bin/reconcile.js      # the original CLI — now calls the packaged API
│   │   ├── index.js              # runReconciliation(...) — one entry point for CLI + API
│   │   ├── API.md                # the FROZEN public surface + the connector contract (what consumers/auditors may rely on)
│   │   ├── src/evidence.js       # manifest + evidence/rules hashing
│   │   ├── src/findings.js       # flattens engine output into finding rows
│   │   ├── src/engine-run.js     # source building + engine invocation + artifact writing
│   │   └── examples/             # source.csv, target_broken.csv, target_clean.csv, types.json
│   └── shared/                   # tiny shared contracts (verdicts, severities, conn types)
└── apps/
    ├── api/                      # Express API + swappable SQLite/Postgres metadata store
    │   ├── src/server.js         # app factory (testable with an in-memory DB) + auth/workspace middleware
    │   ├── src/db.js             # portable schema + open (selects the SQLite or Postgres driver)
    │   ├── src/drivers/          # the driver layer: sqlite (node:sqlite) + postgres (node-postgres `pg`)
    │   ├── src/store.js          # workspace-scoped metadata reads/writes + redacted public projections
    │   ├── src/crypto.js         # envelope encryption for connection secrets at rest
    │   ├── src/evidence-store.js  # publish/read run bundles: local FS or S3 + Object Lock (WORM), per-workspace prefix
    │   ├── src/connectors.js     # connector factory (live Databricks, Snowflake, Oracle, SQL Server, Db2, ODBC)
    │   ├── src/runner.js         # executes a run end-to-end (called by the worker)
    │   ├── src/worker.js         # claim + run pending jobs across all tenants; the polling loop
    │   ├── src/auth/             # identity + RBAC: roles (permission matrix), oidc, saml, sessions, middleware
    │   ├── src/routes/…          # health, auth (SSO/me/logout/IdP/members), organizations, workspaces, projects, table-pairs, runs
    │   ├── worker.js             # run-worker process entry point
    │   └── seed.js               # demo seed
    └── web/                      # React + Vite + Tailwind console (7 screens)
        └── src/{pages,components}/…
```

**Stack:** Node + Express, React + Vite + Tailwind, a swappable metadata store —
SQLite via Node's built-in `node:sqlite` by default (no native module to
compile), or Postgres (`pg`) in production — and local filesystem or S3 (WORM)
for evidence. The store is multi-tenant: organizations contain workspaces, and
every project, table pair, run, finding, and connection profile is isolated to a
single workspace. **Authentication + RBAC are dependency-free** (OIDC/SAML/JWT
verification and session-token signing all use Node's built-in `node:crypto`),
opt-in via `MAP_AUTH_SECRET`, and live entirely in the HTTP layer — the engine
never sees them.

**The engine is not rewritten.** `packages/verification-engine/src/` is the
original harness, byte-for-byte. The package only *adds* a clean programmatic
surface (`index.js`) plus evidence/findings helpers, and the CLI was redirected
to call that same surface so there is exactly one engine.

**The public surface is frozen and the core is provably standalone.**
`packages/verification-engine/API.md` documents the exact exports, file names,
and wire schemas that external consumers and the **offline verifier** may rely
on (everything else is internal/unstable), and a test
(`test/public-api-surface.test.js`) holds `index.js` and `API.md` in lockstep.
Loading the engine — or the `verify-evidence` CLI — pulls in **only Node
built-ins and this package**: no `apps/*`, no `express`, no `pg`, no
`@electric-sql/pglite`, and no live warehouse driver (every driver is optional
and imported lazily via a call-time `import()`). An import-isolation gate
(`test/import-isolation.test.js`, also runnable as `npm run test:standalone
-w @map/verification-engine`) records the engine's real module-load graph and
fails the moment a cloud/app dependency is introduced at load time.

### The evidence bundle

Every run writes `artifacts/runs/<runId>/`:

| File                  | What it is                                                            |
| --------------------- | --------------------------------------------------------------------- |
| `reconciliation.json` | The full, canonical reconciliation output (the authoritative record). |
| `report.html`         | A self-contained, shareable HTML report rendered by the engine.       |
| `manifest.json`       | Run metadata + the hashes that make the bundle audit-grade.           |
| `signature.json`      | An **Ed25519 signature** over the `evidenceHash` — provenance an auditor can verify offline. |

`manifest.json`:

```json
{
  "runId": "run_…",
  "engineVersion": "0.3.0",
  "startedAt": "…",
  "completedAt": "…",
  "sourceName": "…",
  "targetName": "…",
  "keyColumns": ["id"],
  "rulesHash": "sha256:…",
  "evidenceHash": "sha256:…",
  "verdict": "FAIL"
}
```

The **`evidenceHash`** is a SHA-256 over a *canonical projection* of the
reconciliation result — volatile fields (wall-clock timestamps, timing numbers)
are stripped and keys are sorted before hashing. That is what makes it
**reproducible**: re-running the same source/target/rules yields an identical
hash, so an auditor can independently confirm the evidence wasn't altered. (It is
deliberately *not* a hash of the raw file bytes, which would change on every run
just from the embedded timestamp.)

Every bundle is also **signed**. The service wraps the `evidenceHash` with a
detached **Ed25519** signature and writes `signature.json` into the bundle
(alongside `reconciliation.json`), so the proof of provenance travels with the
evidence — to disk and to S3. Signing only *wraps* the hash; it never touches a
count, verdict, or the evidence content, so determinism is unaffected. An auditor
verifies a bundle **offline** — no service, no network, no database, only the
public key — with the engine's standalone CLI:

```bash
node packages/verification-engine/bin/verify-evidence.js artifacts/runs/<runId>
# exit 0 = VALID (untouched + signature good); non-zero = INVALID/tampered. --json for detail.
```

The CLI recomputes the canonical hash with the engine's *own* `evidenceHash`
function and verifies the Ed25519 signature over it, so the auditor's recompute is
byte-identical to what the engine produced. The signing **public key** is served
at `GET /api/signing-key` (no auth) to pin out-of-band; the private key never
leaves the server and is never written into a bundle. See **Audit log & signed
evidence** below.

---

## Local setup

Requirements: **Node ≥ 22.5** (the API uses the built-in `node:sqlite`; the
engine and CLI themselves only need Node ≥ 18).

```bash
npm install      # installs all workspaces (engine, shared, api, web)
```

That's it — no database server, no native build step.

---

## Run the CLI

The original command-line tool is preserved exactly.

```bash
# from the repo root
npm run reconcile -- \
  --source packages/verification-engine/examples/source.csv \
  --target packages/verification-engine/examples/target_broken.csv \
  --key id \
  --types packages/verification-engine/examples/types.json \
  --out out

# or from inside the package
cd packages/verification-engine
node bin/reconcile.js --source examples/source.csv --target examples/target_broken.csv --key id --types examples/types.json --out out
```

It prints the verdict and writes `out/reconciliation.json` and `out/report.html`,
identical to before.

---

## Run the API

```bash
npm run start:api          # http://localhost:4000
# or, with auto-reload while developing:
npm run dev   -w @map/api
```

Useful env vars (all optional):

| Variable            | Default                  | Purpose                                  |
| ------------------- | ------------------------ | ---------------------------------------- |
| `PORT`              | `4000`                   | API port.                                |
| `MAP_DATA_ROOT`     | repo root                | Base for resolving relative file paths.  |
| `MAP_ARTIFACTS_DIR` | `<repo>/artifacts`       | Where evidence bundles are written.      |
| `MAP_DB_DRIVER`     | `sqlite`                 | Metadata backend: `sqlite` (built-in) or `postgres` (`pg`). |
| `MAP_DB_PATH`       | `<artifacts>/metadata.sqlite` | SQLite database file (when driver is `sqlite`).     |
| `MAP_DATABASE_URL`  | —                        | Postgres connection string when `MAP_DB_DRIVER=postgres` (or set discrete `MAP_PG_HOST` / `MAP_PG_PORT` / `MAP_PG_USER` / `MAP_PG_PASSWORD` / `MAP_PG_DATABASE`; `MAP_PG_SSL=1` to require TLS, `MAP_PG_POOL_MAX` for pool size). |
| `MAP_WORKER_POLL_MS`| `1000`                   | Worker idle poll interval (ms).          |
| `MAP_MASTER_KEY`    | dev key at `<artifacts>/master.key` | base64 32-byte key (KEK) that wraps connection secrets. |
| `MAP_EVIDENCE_STORE`| `local`                  | `local` (on-disk) or `s3` (object storage + WORM).        |
| `MAP_S3_BUCKET` / `MAP_S3_PREFIX` | — / `runs`     | Bucket + key prefix when `s3` (objects land under `<prefix>/<workspaceId>/<runId>/`). |
| `MAP_S3_REGION` / `MAP_S3_ENDPOINT` | `us-east-1` / — | Region; endpoint for MinIO / S3-compatible.            |
| `MAP_EVIDENCE_LOCK_MODE` / `MAP_EVIDENCE_RETENTION_DAYS` | `GOVERNANCE` / `3650` | Object Lock mode (`GOVERNANCE`/`COMPLIANCE`) + retention. |
| `MAP_AUTH_SECRET`   | —                        | base64 32-byte key that signs session tokens. **Presence turns authentication + RBAC ON** (SSO required, workspace derived from membership). Absent → auth OFF (header-selected workspace, no permission checks) so local-dev is unchanged. |
| `MAP_AUTH_REQUIRED` | `false`                  | Force auth ON even without a secret (a process-ephemeral signing key is generated). |
| `MAP_AUTH_SESSION_TTL` | `43200` (12h)         | Session/token lifetime in seconds (until expiry or explicit logout). |
| `MAP_AUTH_CLOCK_SKEW` | `120`                  | Tolerance (seconds) for IdP assertion timestamps (OIDC `exp`/`nbf`, SAML conditions). |
| `MAP_SIGNING_KEY`   | dev key at `<artifacts>/signing.key` | base64 **PKCS8 DER** Ed25519 private key used to sign every evidence bundle. Absent → a laptop key is generated once and persisted (mode 0600). Supply from a secrets manager in production. |
| `MAP_SIGNING_KEY_ID`| `default`                | Identifier embedded in `signature.json` (`keyId`) and reported by `GET /api/signing-key`, so verifiers can pin a specific key. |

### Run the worker

`POST …/runs` only enqueues a run; a separate worker executes it off the request
path. Run it alongside the API:

```bash
npm run worker             # repo root (or: npm run worker -w @map/api)
```

`npm run dev` starts the API, the worker, and the web app together, so the demo
works without a second terminal.

The worker process also **ticks the run scheduler** on its own loop: every
`MAP_SCHEDULER_TICK_MS` (default 30s) it enqueues any *due* schedules onto the
same queue it drains (so a scheduled run is just a normal `pending` run the
deterministic worker executes — there is no separate execution path). Set
`MAP_SCHEDULER=off` to disable ticking in this process (e.g. when running a
dedicated scheduler elsewhere). See *Run scheduling & run history* below.

The worker also **drains outbound webhook deliveries** on that loop: every
`MAP_WEBHOOK_TICK_MS` (default 5s) it POSTs any *due* deliveries (with retries +
backoff), up to `MAP_WEBHOOK_BATCH` per scan. Set `MAP_WEBHOOKS=off` to disable
delivery in this process. See *Outbound event bus & redaction* below.

### Endpoints

```
GET  /api/health
GET  /api/signing-key                          # the Ed25519 evidence-signing PUBLIC key (no auth)

# --- identity (active when MAP_AUTH_SECRET is set) ---
POST /api/auth/oidc/callback                   # verify an OIDC ID token → bearer token
POST /api/auth/saml/callback                   # verify a SAML Response  → bearer token
GET  /api/auth/me                              # current principal + their memberships
POST /api/auth/logout                          # revoke the current session
POST /api/organizations/:orgId/identity-providers   # configure an org's OIDC/SAML IdP
GET  /api/organizations/:orgId/identity-providers
POST   /api/workspaces/:wsId/members           # grant a role (owner/admin/engineer/auditor/viewer)
GET    /api/workspaces/:wsId/members
DELETE /api/workspaces/:wsId/members/:subject

POST /api/organizations                        # create an organization (tenant root)
GET  /api/organizations
GET  /api/organizations/:orgId
POST /api/organizations/:orgId/workspaces      # create a workspace inside an org
GET  /api/organizations/:orgId/workspaces
GET  /api/workspaces/:id

POST /api/projects                             # RBAC: project:create
GET  /api/projects                             # RBAC: project:read
GET  /api/projects/:id                         # RBAC: project:read

POST /api/projects/:projectId/table-pairs      # RBAC: tablePair:create
GET  /api/projects/:projectId/table-pairs      # RBAC: tablePair:read

POST /api/connection-profiles    # store warehouse credentials (envelope-encrypted)  RBAC: connectionProfile:create
GET  /api/connection-profiles                  # RBAC: connectionProfile:read
GET  /api/connection-profiles/:id              # RBAC: connectionProfile:read

POST /api/table-pairs/:tablePairId/runs        # RBAC: run:create
GET  /api/projects/:projectId/runs             # RBAC: run:read
GET  /api/runs/:id                             # RBAC: run:read
GET  /api/runs/:id/findings                    # RBAC: finding:read
GET  /api/runs/:id/evidence      # downloads reconciliation.json   RBAC: evidence:read
GET  /api/runs/:id/report        # serves report.html              RBAC: evidence:read
GET  /api/runs/:id/signature     # downloads signature.json        RBAC: evidence:read
GET  /api/runs/:id/verify        # recompute hash + verify signature  RBAC: evidence:verify
POST /api/runs/:id/cutover/signoffs   # record a sign-off (role) on a run             RBAC: cutover:approve
GET  /api/runs/:id/cutover            # go/no-go status: decision + sign-offs + gate   RBAC: run:read
POST /api/runs/:id/cutover            # decide go/no-go; "approved" is GATED (audited) RBAC: cutover:approve

# --- audit log (read-only, append-only + tamper-evident hash chain) ---
GET  /api/audit                  # query the workspace trail (newest-first, filters)    RBAC: audit:read
GET  /api/audit/verify           # recompute the chain; 200 ok / 409 broken             RBAC: audit:read
GET  /api/audit/export           # download the full chain (NDJSON, or ?format=json)    RBAC: audit:export

# --- scoped, revocable API keys (for CI / automation + SCIM clients) ---
POST   /api/api-keys             # mint a key (raw key shown ONCE; mapk_ prefix)         RBAC: apikey:manage
GET    /api/api-keys             # list (redacted — never the key or its hash)           RBAC: apikey:manage
DELETE /api/api-keys/:id         # revoke (idempotent)                                   RBAC: apikey:manage

# --- regulatory control mapping + the per-migration compliance pack ---
POST   /api/table-pairs/:id/controls   # map a migration to a framework control          RBAC: control:manage
GET    /api/table-pairs/:id/controls   # list a migration's control mappings             RBAC: control:read
DELETE /api/controls/:id               # remove a control mapping                        RBAC: control:manage
GET    /api/runs/:id/compliance-pack   # export the compliance pack (verdict + signed    RBAC: compliance:export
                                       #   evidence + controls + audit trail + packHash)

# --- run scheduling (cron/interval) + per-table-pair run history ---
POST  /api/table-pairs/:id/schedules   # create a schedule (kind:cron|interval)          RBAC: schedule:manage
GET   /api/table-pairs/:id/schedules   # list a table pair's schedules                    RBAC: schedule:read
GET   /api/schedules/:id               # read one schedule                                RBAC: schedule:read
PATCH /api/schedules/:id               # enable/disable or change cadence/engine (audited) RBAC: schedule:manage
GET   /api/table-pairs/:id/runs        # paginated run history (STORED totals,            RBAC: run:read
                                       #   newest-first; ?limit=1-200&offset=0)

# --- outbound event bus (signed webhooks) + outbound redaction policy ---
GET   /api/outbound/settings           # read the reveal-exemplars opt-in                 RBAC: subscription:read
PUT   /api/outbound/settings           # set reveal-exemplars (audited)                   RBAC: subscription:manage
POST  /api/webhooks/subscriptions      # create a webhook subscription (audited)          RBAC: subscription:manage
GET   /api/webhooks/subscriptions      # list subscriptions                               RBAC: subscription:read
GET   /api/webhooks/subscriptions/:id  # read one subscription                            RBAC: subscription:read
PATCH /api/webhooks/subscriptions/:id  # enable/disable/url/events/maxAttempts (audited)  RBAC: subscription:manage
DELETE /api/webhooks/subscriptions/:id # remove a subscription (audited)                  RBAC: subscription:manage
GET   /api/webhooks/subscriptions/:id/deliveries  # append-only delivery log for a sub    RBAC: subscription:read
GET   /api/webhooks/deliveries         # delivery log (?subscriptionId & ?eventId)        RBAC: subscription:read
GET   /api/webhooks/events/:id         # a signed, redacted event that was emitted        RBAC: subscription:read

# --- SCIM 2.0 directory provisioning (users + role groups; scim:manage) ---
GET  /api/scim/v2/Users          # list members (filter=userName eq "x", startIndex/count)
POST /api/scim/v2/Users          # provision (idempotent: reconciles the membership)
GET/PUT/PATCH/DELETE /api/scim/v2/Users/:id     # read / replace / patch (active,roles) / deprovision
GET  /api/scim/v2/Groups         # the five role-groups + their members
GET  /api/scim/v2/Groups/:id     # one role-group (id = role_<role>)
PATCH /api/scim/v2/Groups/:id    # add/remove members => assign/revoke that role
```

**Workspace selection + access control (multi-tenancy + auth).** Health is
always open. The `organizations` / `workspaces` admin routes and the SSO
*sign-in* callbacks run without a workspace. Every data route is
workspace-scoped, and how the workspace is chosen depends on whether auth is on:

* **Auth OFF (default, no `MAP_AUTH_SECRET`).** Send the workspace id in the
  **`X-Workspace-Id`** header; absent it, the request falls back to the built-in
  default workspace, so single-tenant and local-dev usage is unchanged. An
  unknown id is **404**, and a resource in another workspace is invisible
  (fetch-by-id 404, listings exclude it). No permission checks run.
* **Auth ON (`MAP_AUTH_SECRET` set).** Every data request must carry
  `Authorization: Bearer <token>` (minted by `POST /api/auth/{oidc,saml}/callback`
  after the IdP assertion is verified). The header **no longer selects a
  workspace on its own**: the principal must be a **member** of the named
  workspace, and a non-member — like an unknown workspace — gets **404** (the API
  never reveals another tenant's existence). The membership's **role** is then
  enforced per route through the RBAC matrix (see *What is fully working*).

The new tables are additive (`users`, `identity_providers`, `memberships`,
`sessions`); the verification engine, the evidence bundle, and the determinism
guarantees are untouched.

`POST …/runs` returns **202** with a `pending` run; the worker then moves it
`pending → running → completed/failed`. Poll `GET /api/runs/:id` for the verdict.

Table-pair config (CSV / JSONL run locally):

A **live Databricks** pair instead points each side at a stored connection
profile and a table (credentials live only in the encrypted profile, never on
the table pair):

```json
{
  "name": "Orders: legacy → Databricks",
  "source": { "type": "databricks", "connectionProfileId": "cp_…", "table": "main.legacy.orders", "columns": ["id", "amount"] },
  "target": { "type": "databricks", "connectionProfileId": "cp_…", "table": "main.warehouse.orders", "columns": ["id", "amount"] },
  "keyColumns": ["id"],
  "rules": { "columnTypes": { "amount": "NUMBER(12,2)" } }
}
```
A live pair runs on the streaming merge-join engine (rows arrive DB-sorted via
`ORDER BY`). Create the profile first:
`POST /api/connection-profiles { "name": "...", "type": "databricks", "config": { "host", "http_path", "token" } }`.

The original CSV / JSONL form is unchanged:

```json
{
  "name": "Transactions: legacy → warehouse",
  "source": { "type": "csv", "path": "packages/verification-engine/examples/source.csv" },
  "target": { "type": "csv", "path": "packages/verification-engine/examples/target_broken.csv" },
  "keyColumns": ["id"],
  "rules": { "columnTypes": { "amount": "NUMBER(12,2)", "score": "FLOAT" } }
}
```

---

## Authentication & RBAC

Off by default (the API is open and the workspace is header-selected, so
local-dev and the demo are unchanged). Set **`MAP_AUTH_SECRET`** (a base64
32-byte key) to turn it on; from then on every data route needs a bearer token
and is RBAC-gated, and the workspace is authorized from the caller's membership.

**Roles** (`src/auth/roles.js` is the single source of truth):

| Role       | Read metadata | Download / open evidence | **Verify evidence** | Create projects / pairs / **runs** | Manage members | Workspace admin |
| ---------- | :-----------: | :----------------------: | :-----------------: | :--------------------------------: | :------------: | :-------------: |
| `owner`    | ✅            | ✅                       | ✅                  | ✅                                 | ✅             | ✅              |
| `admin`    | ✅            | ✅                       | ✅                  | ✅                                 | ✅             | —               |
| `engineer` | ✅            | ✅                       | —                   | ✅                                 | —              | —               |
| `auditor`  | ✅            | ✅                       | ✅                  | —                                  | —              | —               |
| `viewer`   | ✅            | —                        | —                   | —                                  | —              | —               |

`auditor` is the compliance seat: read-only plus `GET /api/runs/:id/verify`,
which **recomputes the evidence hash with the engine's own deterministic
fingerprint and verifies the Ed25519 signature over it** — the same checks the
offline `verify-evidence` CLI performs — without the power to create or run
anything. For a zero-trust check, an auditor pins the public key out-of-band and
re-verifies fully offline with the CLI.

Two more permissions sit alongside the matrix (see **Audit log & signed
evidence**): **`audit:read`** + **`audit:export`** (query / verify / download the
trail) are held by `owner`, `admin`, and `auditor`; **`cutover:approve`** (record
a go/no-go decision on a run) is held by `owner` and `admin`. `engineer` and
`viewer` get none of these.

Phase-4 adds five more (see **Directory provisioning, API keys & the compliance
pack**): **`control:read`** (read a migration's control mappings) is held by all
roles; **`control:manage`** (map/unmap controls) by `owner`/`admin`/`engineer`;
**`compliance:export`** (export the compliance pack) by `owner`/`admin`/`auditor`
— the auditor's deliverable; and **`apikey:manage`** + **`scim:manage`** (mint API
keys, drive SCIM) by `owner`/`admin` only. A **scoped API key** is the exception
to the role model: it authorizes by its explicit scope set, not a role (below).

**Sign-in flow (OIDC shown; SAML is symmetric):**

```bash
# 1) (bootstrap) create an org and wire its identity provider — open, because it
#    precedes anyone holding a token:
curl -XPOST .../api/organizations -d '{"name":"Acme"}'
curl -XPOST .../api/organizations/<orgId>/identity-providers -d '{
  "name":"Okta","protocol":"oidc",
  "config":{"issuer":"https://acme.okta.com","audience":"map","alg":"RS256","publicKey":"-----BEGIN PUBLIC KEY-----\n…"}
}'

# 2) exchange a verified IdP ID token for a bearer token:
curl -XPOST .../api/auth/oidc/callback -d '{"organizationId":"<orgId>","idToken":"<jwt-from-okta>"}'
# → 201 { "token":"sess_…", "tokenType":"Bearer", "expiresAt":"…", "user":{…} }

# 3) the creator of a workspace becomes its owner; thereafter call data routes
#    with the token + workspace:
curl -H 'Authorization: Bearer <token>' -H 'X-Workspace-Id: <wsId>' .../api/projects

# 4) invite teammates with a role (owner/admin only):
curl -XPOST -H 'Authorization: Bearer <token>' -H 'X-Workspace-Id: <wsId>' \
  .../api/workspaces/<wsId>/members -d '{"subject":"alice@acme.com","role":"auditor"}'

# 5) sign out (revokes the session immediately):
curl -XPOST -H 'Authorization: Bearer <token>' .../api/auth/logout
```

A missing/invalid token is **401**; a valid token with no workspace header is
**400**; a workspace the caller isn't a member of — like an unknown one — is
**404** (no existence leak); a permitted role lacking a specific permission is
**403**.

---

## Audit log & signed evidence

Two accountability layers sit on top of the verification core. Neither touches a
count, hash, verdict, or the evidence — they record *who did what* and prove the
evidence *wasn't altered*.

**Tamper-evident audit log.** Security- and verdict-relevant actions are written
to an **append-only, per-workspace hash chain** in the same metadata DB:
`run.triggered`, `evidence.exported`, `cutover.signed_off`, `cutover.approved` /
`cutover.rejected`, `connection_profile.created`, `member.added`, `member.removed`. Each entry's
`hash = sha256(canonical(entry-without-hash))` and that canonical form **includes
the previous entry's `hash`** (`prevHash`). So editing any field, reordering, or
deleting an entry changes every downstream hash and the chain stops validating —
integrity is **structural**, with no secret involved, independently checkable by
anyone who exports the trail. The store exposes **append + read only** (there is
deliberately no update/delete method, and no mutation route — `PUT`/`PATCH`/
`DELETE /api/audit/:id` are 404), and append computes `seq`/`prevHash`/`hash`
inside a transaction against the chain tail so concurrent writes cannot fork it.

```
GET /api/audit                 # newest-first, filter by ?action= &actor= &targetType= &targetId= &since= &until=
GET /api/audit/verify          # recompute end-to-end → 200 { ok:true, head } | 409 { ok:false, brokenAt, reason }
GET /api/audit/export          # NDJSON (or ?format=json) — every line carries seq + prevHash + hash for offline re-verification
```

Reads require **`audit:read`** and export requires **`audit:export`** (`owner` /
`admin` / `auditor`).

**Cutover approval workflow (the go/no-go system-of-record).** The migration
go/no-go is **gated**, and every step is audited, so the audit log *is* the
record of who signed off and who approved. A cutover **cannot be marked
`approved`** until two independent conditions both hold:

* **Verdict gate** — the run is `PASS`, or `WARN` with an explicit `override:
  true` **plus** a non-empty `overrideReason`. `FAIL`, `ERROR`, or a
  not-yet-completed run can **never** be approved, and an override does *not*
  unblock them.
* **Sign-off gate** — every required sign-off role has been collected. The
  required set is configurable per deployment via **`MAP_CUTOVER_REQUIRED_SIGNOFFS`**
  (comma-separated, case-insensitive, e.g. `data-owner,security`); the default is
  empty, so the gate reduces to the verdict rule alone.

`POST /api/runs/:id/cutover/signoffs` (`{ "role", "note"? }`, `cutover:approve`)
records one sign-off; sign-offs accumulate on the run's trail and may come from
different approvers. `POST /api/runs/:id/cutover` (`{ "decision":
"approved"|"rejected", "note"?, "override"?, "overrideReason"? }`,
`cutover:approve`) records the decision — a **blocked** approval returns **409**
naming the unmet conditions (`verdictEligible`, `overrideRequired`,
`missingSignoffs`, `reasons`) and writes **nothing**, so the trail only ever
records a real go; a `rejected` (no-go) needs no gate and is always recorded.
`GET /api/runs/:id/cutover` (`run:read`) returns the current state: the latest
decision (who + when), sign-offs collected vs required, and whether the gate
would currently let an approval through. The approval entry records the verdict,
the collected sign-offs, and any override + reason. None of this alters the run's
verdict or evidence. Chains are strictly **per workspace** (one tenant's entries
never appear in another's, and each chain starts at `seq 1`).

**Ed25519-signed evidence.** Signing is always on. When a run completes, the
service signs the engine's deterministic `evidenceHash` with an **Ed25519** key
and writes `signature.json` into the bundle (and publishes it to S3 with the rest
when `MAP_EVIDENCE_STORE=s3`). `signature.json`:

```json
{
  "alg": "ed25519",
  "keyId": "default",
  "publicKey": "<base64 SPKI DER>",
  "evidenceHash": "sha256:…",
  "signature": "<base64>",
  "signedAt": "…",
  "engineVersion": "0.3.0"
}
```

The signed message is the UTF-8 bytes of the `evidenceHash` string, and Ed25519 is
deterministic, so the same hash + key always yields the same signature. An auditor
verifies a bundle **offline** with the engine's zero-dependency CLI, which
recomputes the canonical hash with the engine's *own* function and checks the
signature:

```bash
node packages/verification-engine/bin/verify-evidence.js artifacts/runs/<runId>
node packages/verification-engine/bin/verify-evidence.js <runId> --pubkey trusted.pem    # pin one key out-of-band
node packages/verification-engine/bin/verify-evidence.js <runId> --pubkeys keyset.json    # verify across rotation by keyId
# exit 0 = VALID; non-zero = INVALID/tampered. --json for { ok, checks:{ hashMatches, signatureValid, keyTrusted } }.
```

The bundle's signed payload is also downloadable at `GET /api/runs/:id/signature`,
and the signing **public material** at `GET /api/signing-key` (no auth) for
pinning.

**Key rotation — verifiable forever.** Signing is a **keyset**: one ACTIVE key
signs new bundles and stamps its `keyId`, plus a published registry of PUBLIC
keys (`keyId -> publicKey`). `GET /api/signing-key` returns the active key **and**
the full keyset (`{ alg, keyId, publicKey, keys: { keyId -> publicKey } }`), so an
auditor can verify **any** historical bundle — across rotations — by its stamped
`keyId` (`verify-evidence --pubkeys`, which accepts a saved signing-key response).
**`MAP_SIGNING_KEY`** (base64 PKCS8 DER) supplies the active private key in
production and **`MAP_SIGNING_KEY_ID`** names it; **`MAP_SIGNING_PUBLIC_KEYSET`**
(a JSON `{ keyId -> publicKey }`, also base64-encoded, or
`MAP_SIGNING_PUBLIC_KEYSET_FILE`) publishes previously-active public keys — all
from a secrets manager. The active key's own public is always merged in, so
rotation only **adds** a verification key. Absent any key, a laptop key is
generated once and persisted to `<artifacts>/signing.key` (mode 0600). Rotation
**never changes any existing bundle's `evidenceHash`** (the hash is content-only,
key-blind); private keys never leave the server and are never written into a
bundle.

---

## Directory provisioning, API keys & the compliance pack

Three layers turn the platform into something a regulated org can operate and an
external auditor can sign off on. None of them touch the engine, the counts, the
hashes, the verdicts, or the evidence.

**Scoped, revocable API keys.** Interactive users sign in via SSO; non-interactive
callers (CI pipelines, SCIM clients) use an **API key** instead. A key is minted
per workspace with an **explicit scope set** — a subset of the RBAC permissions —
and authorizes by those scopes, never by a role. It is a Bearer credential with a
distinct **`mapk_`** prefix; like a session token, the raw key is shown **exactly
once** at creation and only its sha256 is stored, so a DB leak yields nothing
usable. A key carries its own workspace, so a CI caller sends just
`Authorization: Bearer mapk_…` (no `X-Workspace-Id`); a mismatched header is 404.
Keys are listable (redacted) and **revocable** (`DELETE` → the key 401s on the
next call), and `apikey:manage` is owner/admin only. To stop a key escalating,
`apikey:manage`, `workspace:manage`, and `member:manage` are **not grantable** as
scopes. Create + revoke are written to the audit log.

```bash
# mint a CI key that can only run verifications + read evidence
curl -XPOST -H 'Authorization: Bearer <session>' -H 'X-Workspace-Id: <ws>' \
  .../api/api-keys -d '{"name":"ci","scopes":["run:create","run:read","evidence:read"]}'
# -> 201 { "id":"key_…", "prefix":"mapk_AbC123", "scopes":[...], "key":"mapk_…" }   # key shown ONCE
# thereafter, headerless:
curl -H 'Authorization: Bearer mapk_…' .../api/projects
```

**SCIM 2.0 directory provisioning.** With a `scim:manage`-scoped API key wired into
the IdP, workspace memberships are managed from the directory instead of by hand.
`/api/scim/v2/Users` provisions a membership at a role (idempotent — a re-push
reconciles, never duplicates); `active:false` (PATCH) or DELETE **deprovisions**
(removes the membership). `/api/scim/v2/Groups` exposes the **five roles as
groups**, so adding a user to the `role_admin` group via a Group PATCH assigns the
admin role — the standard IdP group-driven role-assignment flow. The last owner
of a workspace cannot be deprovisioned (409). Because an API key already names its
workspace, a standard SCIM client needs no custom header; an owner/admin session
works too (with `X-Workspace-Id`). Provision + deprovision are audited.

**Regulatory control mapping + the compliance pack.** A migration (a table pair)
can be mapped to named controls in a framework — **SOX, Basel, RBI, SEBI, GDPR** —
as attestation metadata. The **compliance pack** (`GET /api/runs/:id/compliance-pack`)
is then a single, self-contained bundle for a run, containing:

* the **migration definition** (source/target/keys) and the run's **verdict + counts**;
* the **signed evidence** — `alg` / `keyId` / `publicKey` / `evidenceHash` /
  `signature` (reconstructed from the run's persisted signature, no file read),
  plus a hash-anchored link to download the full `reconciliation.json`;
* the **control mappings**;
* the relevant slice of the **immutable audit trail**;
* a **`packHash`** over the verification *substance*.

`packHash` is `sha256` over a canonical (sorted-key) projection of the migration +
run + signed evidence + sorted controls. It deliberately **excludes** the
append-only `auditTrail` and the `generatedAt` timestamp, so exporting the same
run with the same control mappings is **reproducible** — byte-identical content
and an identical `packHash` every time — while the trail and timestamp still ride
along as provenance. Export requires `compliance:export` (owner/admin/auditor) and
is itself audited.

---

## Run scheduling & run history

A **schedule** fires a table pair's verification on a cadence; a **run history**
read returns a pair's past runs with their stored, authoritative totals. Both are
the foundation the recurring-verification features build on. Neither touches the
deterministic engine: a scheduler tick only **enqueues** a run onto the same
worker queue, and history only **reads** what the engine already persisted.

**Schedules** (`schedules` table — workspace-scoped, per table pair; additive,
portable `TEXT`/`INTEGER` columns):

```bash
# every 6 hours (interval), or a UTC cron — pick one of kind:interval / kind:cron
curl -X POST .../api/table-pairs/$TP/schedules \
  -H 'Authorization: Bearer '$TOK -H 'X-Workspace-Id: '$WS \
  -d '{ "kind":"interval", "intervalMs":21600000 }'
curl -X POST .../api/table-pairs/$TP/schedules \
  -d '{ "kind":"cron", "cron":"0 2 * * 1-5" }'      # 02:00 UTC, Mon–Fri
# → 201 { "id":"sch_…", "enabled":true, "nextRunAt":"…", … }

# pause / resume / re-cadence (audited); re-enabling rolls nextRunAt forward
curl -X PATCH .../api/schedules/$SCH -d '{ "enabled":false }'
curl -X PATCH .../api/schedules/$SCH -d '{ "intervalMs":3600000 }'
```

* `kind` is `interval` (`intervalMs` ≥ 60000) or `cron` (a standard 5-field cron:
  `minute hour day-of-month month day-of-week`, evaluated in **UTC**, supporting
  `*`, lists, ranges, and `*/n` steps; when both day fields are restricted, a
  match on **either** fires). An optional `engine` override is carried to the run.
* `next_run_at` is the soonest fire time. The scheduler claims the soonest **due**
  schedule **atomically** and advances `next_run_at` past *now* inside the
  transaction (Postgres `FOR UPDATE SKIP LOCKED`; SQLite `BEGIN IMMEDIATE`), so
  **concurrent ticks can't double-enqueue** the same schedule.
* A scheduled run is enqueued exactly like `POST …/runs` — same `pending` row,
  same worker, **same deterministic evidence bundle**. Each create / update /
  enable / disable, and each **firing** (`schedule.triggered`, against the
  enqueued run), is written to the immutable audit log. Managing schedules
  requires `schedule:manage` (owner/admin/engineer); reading needs `schedule:read`
  (all roles).

**Run history** (paginated, newest-first; reads `verification_runs` only):

```bash
curl ".../api/table-pairs/$TP/runs?limit=20&offset=0" \
  -H 'Authorization: Bearer '$TOK -H 'X-Workspace-Id: '$WS
# → { "tablePairId":"tp_…", "total":42, "limit":20, "offset":0,
#     "runs":[ { "verdict":"FAIL", "matchedRows":…, "evidenceHash":"sha256:…",
#                "completedAt":"…" }, … ] }   # STORED totals — never recomputed
```

Each entry carries the run's **stored** verdict, counts, `evidenceHash`, and
timestamps exactly as the engine recorded them — the history layer never
re-derives a number. Reading requires `run:read`.

---

## Outbound event bus & redaction

A single primitive for everything that leaves the platform: when a run reaches a
terminal state the worker emits a **signed event** and fans it out to workspace
webhook **subscriptions** as retried, idempotent **deliveries** — and every
outbound body first passes through the **outbound redaction** layer, which masks
raw cell data unless the workspace has explicitly opted in. None of this touches
the deterministic engine: events only **read** authoritative stored totals.

**Events + signature.** On `run.completed`, `finding.critical` (a completed run
with a high-severity finding), or `run.failed`, the worker builds the event body
**once** per (run, type), signs `"<timestamp>.<body>"` with the **F2 Ed25519
evidence-signing keyset**, and stores it immutably. A recipient verifies it with
the published public key:

```
POST <your endpoint>
  X-MAP-Event: run.completed
  X-MAP-Delivery-Id / X-MAP-Idempotency-Key: <stable per logical delivery>
  X-MAP-Timestamp: <ms>
  X-MAP-Signature: <base64 ed25519>   over  "<X-MAP-Timestamp>.<raw body>"
  X-MAP-Signature-KeyId / X-MAP-Signature-Alg: <keyId> / ed25519
# verify: fetch GET /api/signing-key -> keys[keyId], then ed25519.verify
```

The body carries the run's **authoritative** totals (counts, verdict,
`evidenceHash`) and the signed-evidence reference by id — never the bundle.

**Outbound redaction (default-safe).** Finding exemplars (`expectedValue` /
`actualValue`), the row `key`, and the raw `diagnosis` are RAW cell data
(PII/PCI). By **default** they are masked to a `{ sha256, length }` token (a
"hashed exemplar": correlatable, not readable). Raw values leave only when a
workspace opts in — and even then, connection secrets never do (the assembled
body is also run through `redact.js`, so a secret-named field can never appear).
This default governs **all** external surfaces (webhooks now; notifications /
exports later).

```bash
# opt in to raw exemplars for THIS workspace (owner/admin; audited)
curl -X PUT .../api/outbound/settings -d '{ "revealExemplars": true }'

# subscribe an endpoint (owner/admin; audited)
curl -X POST .../api/webhooks/subscriptions \
  -d '{ "url":"https://hooks.example.com/map", "events":["run.completed","finding.critical"] }'
# events: ["*"] for all; maxAttempts 1-10 (default 5)
```

**Delivery + retries + idempotency.** Each (event, subscription) becomes one
logical delivery with a **UNIQUE idempotency key**, so re-emitting a run (or a
retry) can never create a duplicate logical delivery — the same key is sent to
the recipient so it can dedupe too. Failed deliveries retry with exponential
backoff (1 min → capped 1 h) until `maxAttempts`, then go `exhausted`; the
delivery row tracks status + attempts, and each terminal outcome
(`webhook.delivered` / `webhook.failed`) is on the immutable audit chain. The
worker drains deliveries on its own loop (or run a dedicated process via
`runDeliveryWorker`). Inspect them at `GET /api/webhooks/subscriptions/:id/deliveries`.

Subscription management and the reveal opt-in are **owner/admin** only
(`subscription:manage`); reading subscriptions, the delivery log, and emitted
events needs `subscription:read`. (Note: outbound URLs are not SSRF-filtered —
front them with an allowlist/egress proxy in production.)

---

## Run the frontend

```bash
npm run dev   -w @map/web      # http://localhost:5173  (proxies /api → :4000)
npm run build -w @map/web      # production build to apps/web/dist
```

Or start **both** the API and the web app together:

```bash
npm run dev                    # from the repo root
```

The screens: **Projects → Project detail → Create table pair → Runs → Run
detail → Findings → Evidence report viewer**, plus a read-only **Auditor portal**
(open any run, re-verify its evidence hash in the browser, map controls, export
the compliance pack).

---

## Seed the demo

```bash
npm run seed                   # creates "Demo Migration" + one table pair
```

It wires `source.csv` against the intentionally-broken `target_broken.csv`,
keyed on `id`, with the example column types — so the demo run ends in a **FAIL**
with real findings.

---

## Run a verification (end to end)

1. `npm install`
2. `npm run seed`
3. `npm run dev`
4. Open **http://localhost:5173**, click **Demo Migration**.
5. Click **Run verification** on the table pair — the run is enqueued.
6. The worker (started by `npm run dev`) executes it within a second; the run
   resolves to verdict **FAIL**, `300` source / `300` target rows,
   `292` matched · `7` mismatched · `1` missing · `1` extra, `9` failing gate
   checks, and an `evidenceHash`.
7. **View findings** — severity-ranked differences (the top one is a *critical*
   magnitude shift on `amount`).
8. **Open report** — the self-contained HTML evidence report.
9. **Download evidence** — `reconciliation.json`.

Driving it purely over the API instead:

```bash
# enqueue the run on the seeded table pair (id printed by `npm run seed`)
curl -XPOST http://localhost:4000/api/table-pairs/<tablePairId>/runs
# → 202 { "status": "pending", "verdict": null, … }

# the worker (running via `npm run dev` or `npm run worker`) executes it; poll:
curl http://localhost:4000/api/runs/<runId>
# → { "status": "completed", "verdict": "FAIL", "matchedRows": 292, "evidenceHash": "sha256:…" }
```

---

## How to open the report

* In the UI: **Run detail → Open report** (new tab) or **Evidence report viewer**
  (embedded).
* Direct URL: `GET /api/runs/:id/report`.
* On disk: `artifacts/runs/<runId>/report.html` — fully self-contained, openable
  in any browser with no server.

---

## Run the tests

```bash
npm test          # runs every workspace's tests
```

* **Engine — 166 tests.** All original harness tests, untouched, plus the
  packaged-API tests (result shape + the three artifacts, a well-formed manifest,
  **evidence-hash stability** and **sensitivity**, the findings projection, the
  pure manifest projection, and two integration tests that drive **schema-drift +
  declarative assertions through `runReconciliation`** and prove the hash stays
  reproducible with rules attached), and the new feature suites:
  * **Schema drift (11)** — added / dropped / retyped detection, severity
    (dropped & retyped → FAIL, added → WARN), type-synonym normalization, column
    exclusion, stable ordering, and `schemaDrift:false` opt-out, asserted in the
    engine verdict.
  * **Declarative assertions (15)** — column-compare profiles (exact + tolerance),
    referential integrity, uniqueness, cardinality, per-row business rules, and
    aggregate bounds — each tested for pass / fail / severity, in **both** the
    in-memory and the streaming engines, plus the null-when-no-rules case.
  * **Partitioned execution (11)** — the headline guarantee:
    `evidenceHash(partitioned merge) === evidenceHash(single pass)` over clean,
    mixed-defect, **and sampled** data and across partition counts 1–16;
    order-independent aggregate combination; schema preservation; the merged
    result carrying **no** `aggregateState`; and the range helpers.
  * **Pushdown (6)** — the aggregate-gate SQL shape, advisory pass/fail on
    row-count and exact/approx SUM differences, and `COUNT(*)` pushdown.
  * **New connectors (7)** — install-hint errors when an optional driver is
    absent, the connector result **contract** verified end-to-end through a fake
    transport, and BigQuery numeric-wrapper normalization.
  * **Public API surface — frozen (5)** — every export external consumers and the
    offline verifier may rely on (`runReconciliation`, `reconcile`,
    `mergeJoinReconcile`, `partitionedReconcile`, `evidenceHash`,
    `verifyEvidenceSignature`, `publicKeyFromString`, `RECONCILIATION_FILE`,
    `SIGNATURE_FILE`, `ENGINE_VERSION`, the source factories + `sqlSource` /
    `arrayConnector`) must exist on `index.js` with the right type, the file-name
    constants hold their values, `ENGINE_VERSION` matches `package.json`, and
    **every public name is documented in `API.md`** — so the contract in
    `packages/verification-engine/API.md` and the code cannot silently drift.
  * **Import isolation — the standalone gate (4)** — a child process records the
    engine's real **module-load resolution graph** (via an ESM `resolve` loader
    hook) when it imports `index.js`, and asserts the closure is **exclusively
    Node built-ins + this package** — no `apps/*`, no `express`, no `pg` /
    `pg-cursor`, no `@electric-sql/pglite`, and **no live warehouse driver**
    (each is optional and imported lazily via a call-time `import()`, so it never
    loads). A static, comment/string-aware scan holds **both CLI entrypoints** to
    the same rule without executing them, and negative controls prove the gate
    **trips on a forbidden static import** while **ignoring call-time `import()`**
    and look-alikes inside comments/strings. The gate fails the moment a cloud/app
    dependency is introduced at module load.
  * **Standalone CLI (5)** — proof the engine + offline verifier run with **only
    the engine workspace and Node built-ins** (no service, network, DB, or
    driver): `bin/reconcile.js` writes a bundle from the example pair, it is
    signed with an **ephemeral Ed25519 key using only `node:crypto`** in the exact
    `signature.json` schema the service emits, and `bin/verify-evidence.js`
    returns **VALID (exit 0)** with all checks passing; **pinning** the real
    public key passes while a different key gives `keyTrusted:false` (non-zero);
    **tampering** with a count in `reconciliation.json` flips `hashMatches:false`
    (exit 1); and a **`FAIL`** bundle is just as verifiable as a **`PASS`** one
    (verification is tamper-detection, not verdict). Every child runs with
    `cwd` = the engine package and an emptied `NODE_PATH`.
  * **Key rotation — keyset verification (6)** — signed evidence stays verifiable
    across rotation, forever: sign under **keyA**, rotate the active key to
    **keyB**, then verify **both** an old (keyA) and a new (keyB) bundle against
    the published **keyset** (`{ keyId -> publicKey }`, selected by the bundle's
    stamped `keyId`) — `ok:true` for both; an **unknown keyId** yields
    `keyTrusted:false`; a trusted keyId whose published key ≠ the bundle's key is
    **rejected** (no re-sign under a trusted keyId); **rotation never changes a
    pre-rotation bundle's `evidenceHash`** (content-only, key-blind); single
    out-of-band pinning still works and **wins** over a keyset; and the
    `verify-evidence --pubkeys` CLI selects by `keyId` end-to-end (old + new
    VALID/exit 0, unknown INVALID/exit 1).
* **API — 90 tests** over the real Express app on an in-memory database: health,
  project + table-pair creation, **a `FAIL` run** (counts + evidence hash +
  findings + report), **credentials never returned**, the **async run lifecycle**,
  **envelope encryption** (+ tamper rejection), the **connection-profile store**,
  a **live Databricks run** end-to-end with a reproducible hash, plus **evidence
  storage**: the local store is a no-op, the S3 store uploads each artifact under
  a per-run prefix with an Object Lock + retain-until date, a **WORM-locked object
  cannot be overwritten or deleted**, and a run published to S3 yields the **same
  evidence hash** as a local run while the report/evidence endpoints stream from S3.
* **Postgres data layer** is covered by driving the store over an in-process
  **`pglite`** (real Postgres in WASM) through the same driver builder the
  production `pg` driver uses: CRUD parity, FIFO queue draining via `FOR UPDATE
  SKIP LOCKED`, aggregate counts arriving as JS numbers, and — the headline —
  a `FAIL` run on Postgres producing the **byte-identical `evidenceHash`** of the
  same run on SQLite (the backend never changes a verdict, count, or hash).
* **Multi-tenant isolation** is proven over **both** drivers: a workspace-scoped
  store cannot read another workspace's project, table pair, run, findings, or
  connection profile (fetch-by-id is null, listings exclude it), and over HTTP the
  API answers **404** across the tenant boundary and for an unknown workspace,
  while each workspace still sees its own data.
* **Authentication primitives** (19 tests) exercise the real `node:crypto`
  verification paths with locally minted, valid assertions — no IdP, no network.
  OIDC: a correctly-signed ID token verifies and maps its claims; a tampered
  signature, wrong key/secret, issuer/audience mismatch, and expiry are each
  rejected; **alg-confusion is rejected** (a token cannot downgrade the
  configured algorithm, e.g. `alg:"none"`); RS256 verifies with the matching
  public key and fails with a different one. SAML: a signed assertion verifies
  and maps NameID + attributes; a wrong cert, a **post-signing NameID tamper**
  (digest mismatch / signature-wrapping defense), issuer mismatch, an expired
  conditions window, an unsigned Response, and a mismatched audience are each
  rejected. Session tokens mint → parse round-trip, and a tampered or malformed
  token fails the signature check.
* **RBAC over HTTP with auth ON** (11 tests) drives the real app with
  `{ authEnabled: true }`: a data route is **401** without a bearer token and
  **400** without a workspace header; OIDC sign-in is **401** when the token
  doesn't verify against the configured IdP. The **cross-workspace authz
  boundary** is proven — a member of one workspace presenting another's id gets
  **404** (no existence leak) while still seeing its own. `/auth/me` reports the
  principal + memberships, and **logout revokes the session** (the token then
  401s). The headline: **each of the five roles is held to its exact permission
  surface** — owner/admin do everything (incl. member management), engineer does
  the work but cannot manage members or verify evidence, **auditor is read-only +
  `evidence:verify`** but cannot create or run, and viewer reads metadata but not
  raw evidence. The **auditor verify endpoint recomputes the byte-identical
  evidence hash the engine recorded** (determinism, surfaced to compliance), an
  **admin cannot grant owner/admin** (privilege ceiling), the **last owner cannot
  be removed**, and a **role change takes effect immediately** (the role is read
  per-request, so promoting a viewer to engineer unlocks run creation on the same
  token).
* **Audit log** (9 tests) drives the auth-ON app: security-relevant actions
  **append entries** (`run.triggered`, `evidence.exported`, `cutover.approved`,
  `connection_profile.created` with no secret in the metadata, `member.added` /
  `member.removed`); `GET /api/audit/verify` recomputes the chain to **ok:true**;
  the trail has **no mutation surface** (`DELETE`/`PUT`/`PATCH /api/audit/:id` are
  404); **tampering is detected** — a direct `UPDATE` of a stored row makes
  `verifyAuditChain` return `ok:false` with the breaking `seq` (and the endpoint
  409s); **export** is NDJSON whose every line carries `seq` + `prevHash` + `hash`;
  **RBAC** holds (`audit:read`/`export` for owner/admin/auditor, 403 for
  engineer/viewer); and chains are **per-workspace** (one workspace never sees
  another's entries).
* **Cutover approval gate** (11 tests): the **pure gate** is exercised across
  every verdict × override × sign-off combination — `PASS` approves, `FAIL` /
  `ERROR` / pending **never** approve (an override does not unblock them), `WARN`
  approves **only** with an explicit override **and** a reason (the override
  path), required sign-offs must **all** be collected (case-insensitive,
  order-independent), and the verdict + sign-off conditions are **independent**.
  Over the real auth-ON app: a `FAIL` approval is **409 and records nothing**
  while a rejection is always audited; a `WARN` is blocked until `override` +
  `overrideReason` (then recorded with both); a configured required-sign-offs
  gate **blocks until each role is collected** (across different actors), the
  status endpoint and approval entry reflect the collected sign-offs, and the
  trail (sign-offs + approval) still **verifies**; and **RBAC** holds —
  sign-off/decide need `cutover:approve` (owner/admin), status read needs only
  `run:read`.
* **Ed25519 signing** (6 tests): a completed run carries a signature, `signature.json`
  exists in the bundle, and `GET /api/runs/:id/signature` returns a well-formed
  payload signing the run's `evidenceHash`; the engine's **offline**
  `verifyEvidenceSignature` over the bundle is **ok:true**; **tampering is caught**
  — a mutated `reconciliation.json` flips `hashMatches:false`, a flipped signature
  byte flips `signatureValid:false`; **pinning** the real public key passes while a
  different key gives `keyTrusted:false`; signing is **deterministic** (the same
  hash + key re-signs byte-identically) and **never changes the `evidenceHash`**;
  and the standalone **`verify-evidence` CLI exits 0** on a good bundle and **1**
  on a tampered one. A separate **keyset / rotation** suite (5 tests, no install
  required) covers the service side: `getPublicKeyInfo()` publishes the **active
  public key plus the full keyset** (`keys: { keyId -> publicKey }`), the active
  key is always in the keyset and **authoritative for its own keyId**, the
  published keyset verifies **both** a live active-key bundle **and** a
  rotated-out key's bundle, an **unknown keyId** is untrusted, and the published
  material **never contains a private key**.
* **API keys** (5 tests): create returns the raw `mapk_` key **exactly once** and
  listings never expose the key or its hash; a key **authenticates headerless**
  and is **confined to its scope set** (an in-scope read succeeds, an out-of-scope
  write is 403, a mismatched workspace header is 404); **revocation 401s** the key
  immediately and is idempotent; **only owner/admin manage keys** and
  **non-grantable scopes are refused**; create + revoke are audited and the chain
  still verifies.
* **Control mapping + compliance pack** (5 tests): mapping a migration to a
  framework control is **idempotent** (re-map updates, no duplicate), an unknown
  framework is 400, and map/unmap is **RBAC-gated** (owner/admin/engineer manage,
  all read) and **audited**. The pack is asserted **COMPLETE** — verdict, signed
  evidence (`alg`/`keyId`/`publicKey`/`evidenceHash`/`signature`), ≥1 control
  mapping, a non-empty audit trail, and a `packHash` recomputed from the content —
  and **REPRODUCIBLE** — two exports yield an identical `packHash` and identical
  content (modulo `generatedAt` + the trail). `compliance:export` is
  owner/admin/auditor only, and the export is audited.
* **SCIM 2.0** (6 tests): a `scim:manage` API key drives SCIM **headerless** and
  `scim:manage` is **required** (a `project:read` key and an engineer session are
  403); POST **provisions** a membership at a role and a re-POST is **idempotent**;
  `filter=userName eq` works; **PATCH active:false** and **DELETE** both
  **deprovision** (reconciled against the real memberships table); the five
  **role-groups** are exposed and a **Group PATCH add-member assigns the role**;
  the **last owner cannot be deprovisioned** (409); and provision/deprovision are
  audited (admin-session path covered too).
* **Run scheduling + run history** (14 tests): the **pure** cadence math is
  verified — interval and a UTC 5-field cron (quarter-hour, daily, a weekday, the
  day-of-month/day-of-week **OR** rule), always **strictly after** the reference
  instant, with bad kind/interval/cron rejected. A **due schedule enqueues exactly
  one run** that the **existing worker completes deterministically** (its
  `evidenceHash` equals a manually-triggered run's — identical inputs, identical
  bundle) and the firing is **audited** (`schedule.triggered`); **disabling stops
  firing**; the claim is **idempotent** (a re-tick enqueues nothing, and a
  genuinely **concurrent** Postgres `FOR UPDATE SKIP LOCKED` claim yields exactly
  one winner — no double-enqueue); **history is newest-first + paginated** with
  **stored** authoritative totals (never recomputed). Over HTTP, schedule
  management is **RBAC-gated** (`schedule:manage`; a viewer is 403, an engineer
  201) and **audited**, the history endpoint returns stored totals to any
  `run:read` role, and an **end-to-end** fire goes through the same worker and is
  recorded.
* **Outbound event bus + redaction** (9 tests): exemplars are **masked** to a
  hashed token by default and pass through raw **only** after the per-workspace
  opt-in, while a secret-named field is **always** stripped (even when revealing).
  A terminal run emits a **signed** event (Ed25519 over `"<ts>.<body>"`) a
  recipient **verifies** with the published key — and a **tampered** body fails
  verification. **Emission is idempotent** (deterministic event ids; re-emit adds
  no event/delivery), and a **retried delivery is idempotent** (failure → backoff
  → success updates ONE row with the SAME idempotency key, no duplicate logical
  delivery); delivery **exhausts** after `maxAttempts` and is audited. Over HTTP,
  subscription management + the reveal opt-in are **RBAC-gated** to owner/admin
  (an engineer/viewer is 403) and **audited**, read is open to `subscription:read`,
  and an **end-to-end** run emits a signed, masked webhook the captured recipient
  verifies and the delivery log records.

`npm run build` builds the web app; `npm run dev` starts API + web together.

---

## What is fully working

* The deterministic engine, packaged behind one `runReconciliation(...)` API used
  by **both** the CLI and the server. CLI output is unchanged.
* Per-run evidence bundle (`reconciliation.json` + `report.html` + `manifest.json`)
  with a reproducible `evidenceHash` and `rulesHash`.
* Full API: projects, table pairs, runs, findings, evidence download, HTML report.
* **Swappable metadata store**: the same async repository runs on built-in
  `node:sqlite` (zero-dependency dev default) or **Postgres** (`pg`, an optional
  dependency) selected by `MAP_DB_DRIVER` — one portable schema, one `store.js`
  contract, identical verdicts/counts/hashes on either backend. The run claim is
  atomic on both (`FOR UPDATE SKIP LOCKED` on Postgres, `BEGIN IMMEDIATE` on
  SQLite).
* **Multi-tenancy with hard isolation**: organizations contain workspaces, and
  every project, table pair, run, finding, and connection profile is scoped to a
  single workspace. Reads filter by workspace and writes stamp it, so no query
  crosses the boundary; the API selects the workspace via the `X-Workspace-Id`
  header (default workspace when absent) when auth is off, or by membership when
  auth is on (below). The global run queue is the one deliberate exception — a
  single worker drains every tenant, then scopes all per-run work to that run's
  workspace.
* **Authentication (SSO) + RBAC** — opt-in, off by default so local-dev is
  unchanged; turned **on** by setting `MAP_AUTH_SECRET`. Sign-in is via
  **OIDC** (a signed ID token, RS256 or HS256, verified with `node:crypto` —
  issuer/audience/expiry checked and the algorithm pinned to the configured one)
  or **SAML 2.0** (an RSA-SHA256-signed assertion, verified with a digest +
  signature-wrapping defense and a conditions-window check), both validated
  against an administrator-configured per-organization identity provider. A
  successful sign-in mints a **bearer token** backed by a server-side `sessions`
  row, so it is both signature-checked **and revocable** (`POST /api/auth/logout`)
  and expires (`MAP_AUTH_SESSION_TTL`). With auth on, the `X-Workspace-Id` header
  is **no longer trusted on its own**: the workspace is authorized from the
  principal's **memberships**, and a non-member (or unknown workspace) is **404**.
  **Five roles** — `owner`, `admin`, `engineer`, `auditor` (read-only + evidence
  verification), `viewer` — are enforced at the API layer by a single permission
  matrix (`src/auth/roles.js`); `GET /api/runs/:id/verify` re-verifies an evidence
  bundle's hash for the auditor seat using the engine's own deterministic
  fingerprint. None of this touches the engine, the counts, the hashes, the
  verdicts, or the evidence — identity decides *who* may call and *what* they may
  do, never *what the answer is*.
* **Tamper-evident audit log** — security-relevant actions (run triggered,
  evidence exported, cutover signed-off / approved / rejected, connection profile
  created, membership changed) are written to an **append-only, per-workspace hash
  chain** in the metadata DB; each entry binds the previous entry's hash, so any
  edit, reorder, or deletion is detectable by re-verification. The store exposes
  append + read only (no update/delete, no mutation route), and the trail is
  queryable / verifiable / exportable (NDJSON) under `audit:read` / `audit:export`.
* **Cutover approval gate (go/no-go system-of-record)** — a cutover cannot be
  marked `approved` until the run is `PASS` (or `WARN` with an explicit override +
  reason; `FAIL`/`ERROR`/pending never approve) **and** every required sign-off is
  collected. Required sign-offs are configurable via `MAP_CUTOVER_REQUIRED_SIGNOFFS`;
  sign-offs, approvals, and rejections are recorded in the audit log and the gate
  state is reconstructed from that trail. A blocked approval is a 409 that records
  nothing. None of this touches a count, hash, verdict, or evidence.
* **Ed25519-signed evidence + offline verifier** — every completed run's bundle
  carries a `signature.json` over the deterministic `evidenceHash`; the engine
  ships a zero-dependency `verify-evidence` CLI that recomputes the canonical hash
  and checks the signature **offline** (exit 0/1), the public key is served at
  `GET /api/signing-key`, and the private key never leaves the server. Signing only
  wraps the hash — counts, verdicts, evidence, and determinism are untouched.
* **Scoped, revocable API keys** for non-interactive callers — minted per
  workspace with an explicit permission scope set (authorized by scopes, not a
  role), a `mapk_` Bearer that is shown once and stored only as a hash, workspace-
  bound (headerless), listable/redacted, revocable, and audited on create + revoke.
* **SCIM 2.0 directory provisioning** — `/scim/v2/Users` + `/scim/v2/Groups` with
  the five roles as groups, idempotent provisioning that reconciles the existing
  `memberships` table, deprovision via `active:false`/DELETE, a last-owner guard,
  and an audit entry per provision/deprovision. Driven by a `scim:manage` API key
  (no custom header) or an owner/admin session.
* **Regulatory control mapping + a reproducible compliance pack** — map a
  migration to named controls (SOX/Basel/RBI/SEBI/GDPR), then export a single
  per-run bundle (verdict + signed evidence + control mappings + audit-trail slice)
  with a deterministic `packHash` over the verification substance, so the same run
  + controls always export to an identical hash. Mapping + export are audited.
* **Read-only auditor portal** (web) — open any run, read its verdict + findings,
  **re-verify the evidence hash in the browser**, map controls, and export the
  compliance pack, without the ability to create or run anything.
* React + Tailwind console: create projects and table pairs, trigger runs, read
  verdicts and counts, triage findings, view/download evidence — plus a read-only
  **auditor portal** that re-verifies the evidence hash in the browser, maps
  controls, and exports the compliance pack.
* CSV **and** JSONL local verification, executed **asynchronously** by a worker
  off the request path (`pending → running → completed/failed`).
* **Live Databricks runs**, end-to-end: an envelope-encrypted connection-profile
  store holds the credentials, the worker opens the connector and the engine
  streams the sorted tables through the merge-join — same evidence bundle and
  reproducible hash as a local run.
* **Warehouse + lakehouse connector breadth.** Beyond Snowflake/Databricks/Oracle/
  SQL Server/Db2/ODBC, the engine now ships thin, lazy-loaded adapters for
  **PostgreSQL** and **Amazon Redshift** (`pg` + `pg-cursor`, server-side
  cursor streaming), **Google BigQuery** (`@google-cloud/bigquery`, result-stream),
  and **Apache Iceberg** / **Delta Lake** through a **Trino** engine
  (`trino-client`). Each speaks the identical `{ query, count, close }` contract,
  so the engine, the merge-join, and the evidence bundle are unchanged regardless
  of source; every driver is an *optional* dependency installed on demand
  (`npm run drivers postgres|bigquery|lakehouse`). All are registered in the API
  connector factory and the shared connection-type list. See `CONNECTORS.md` for
  the per-engine ordering/collation guidance (the merge-join needs binary-ordered
  keys; Postgres wants `COLLATE "C"` or `clientSort`, Redshift defaults to
  `clientSort`, BigQuery/Trino already order by code point).
* **Schema-drift detection as a first-class finding.** Every run diffs source vs
  target columns and reports **added / dropped / retyped** columns with severity
  (a dropped or retyped column **FAILs** the run — data loss / a broken downstream
  contract — an added column **WARNs**), folded into the verdict by the same
  escalate-only rule the rest of the engine uses. Type comparison normalizes
  synonyms (`INTEGER`≡`INT`, `NUMERIC`≡`DECIMAL`) and case/whitespace while keeping
  precision/width, so `NUMBER(12,2)`→`NUMBER(10,0)` is drift but `INTEGER`→`INT`
  is not; a retype is only claimed when the caller supplies source-side types, so
  there are no false positives. Surfaced in the JSON result, the findings list,
  and the HTML report; opt out per table-pair with `schemaDrift:false`.
* **Richer, declarative, deterministic rules.** Beyond column-type tolerance, a
  table-pair can carry an `assertions` list (and `columnRules` sugar) evaluated by
  **deterministic code only** — no model ever decides pass/fail: **per-column
  equality/tolerance profiles**, **referential integrity** (every value resolves to
  a reference set / source column), **uniqueness** and **cardinality** bounds,
  **per-row business assertions** (`>=`, `in`, `matches`, `not_null`, …), and
  **aggregate bounds** (`SUM/MIN/MAX/COUNT ≤ N`). Each rule is expressed as data
  (a JSON spec), never code, so a malformed rule can only be rejected; each runs
  inline in the single streaming pass **and** over the in-memory scans; a failing
  rule raises the verdict and appears as a finding with capped exemplars.
* **Partitioned, constant-memory execution for large tables.** A run can split the
  key space into ranges, reconcile each range independently (in parallel, each a
  constant-memory streaming merge-join), and merge the results — with a guarantee
  the test suite enforces: **the merged `evidenceHash` is byte-identical to a
  single pass over the same data**, including under sampling and for any partition
  count. Counts add, aggregates combine through order-independent fingerprints,
  exemplars concatenate in key order and re-cap, and the sample plan is computed
  from the global row count so every partition samples the same keys. A bundled
  benchmark (`bench/partition-bench.mjs`) demonstrates peak memory staying
  **sublinear** in row count (25× the rows → ~4× the heap).
* **Aggregate / `COUNT(*)` pushdown (advisory pre-gate).** The cheap gate — do the
  two sides even have the same row count, `SUM`, `MIN`/`MAX`? — can be pushed
  **into** the warehouse as one aggregate query per side, returning in
  milliseconds before any rows are streamed. It is deliberately **out of the
  evidence-hash path** (a warehouse cannot reproduce the engine's value-set
  fingerprints): a pushed-down difference is a fast, true FAIL signal, but a match
  never substitutes for the hashed row-level diff. `COUNT(*)` pushdown also seeds
  the deterministic sample plan.
* **Encrypted-at-rest connection secrets** (AES-256-GCM envelope: per-secret data
  key wrapped by a master key) that are **never returned by any API response**.
* **Evidence storage is pluggable**: local filesystem (default) or **S3-compatible
  object storage** with per-run prefixes, configurable retention, and **Object
  Lock (WORM)** so a published evidence bundle is immutable. The `evidenceHash`,
  `rulesHash`, and engine version are persisted on the run, so reads never depend
  on the bundle's location — and the hash is identical whether stored local or in
  S3.
* Credential redaction on every response.
* Demo seed and a green test suite.

## What is a placeholder

* **Live warehouse drivers.** Every live driver (Snowflake, Databricks, Oracle,
  SQL Server, Db2, ODBC, **PostgreSQL, Redshift, BigQuery, and Iceberg/Delta via
  Trino**) is an *optional* dependency installed on demand via a driver profile
  (`npm run drivers <warehouse>`); a run against an engine whose driver isn't
  installed is recorded as `failed`/`ERROR` with an install hint. Only Databricks
  is exercised against a live end-to-end path in the test suite; the others are
  covered by a connector-contract test (the engine consumes their row stream
  through a fake transport) plus the install-hint error path.
* **Tenant-bootstrap seam.** Creating an organization and wiring its **first**
  identity provider are open operations (no token required) because they
  necessarily precede anyone holding one — you cannot sign in until an IdP
  exists. In a real deployment these would sit behind a platform-admin
  credential or out-of-band provisioning; that hardening is a later step. It does
  **not** weaken data access: once a workspace has members, every
  workspace-scoped route is fully RBAC-gated. (Once auth is on, the *creator* of
  a workspace automatically becomes its first `owner`, so a fresh workspace is
  reachable by exactly that principal until they invite others.)
* **Billing + marketplace** — deliberately out of scope for now. Authentication
  (OIDC/SAML SSO), session/token management, per-workspace RBAC, a tamper-evident
  audit log, Ed25519-signed evidence, **scoped/revocable API keys, SCIM 2.0
  directory provisioning, regulatory control mapping, and the per-migration
  compliance pack are all in place** (above); what remains is the commercial
  surface (metering, plans, invoicing) and a marketplace.

## Known limitations

* The run queue is a column in the metadata table, drained by a polling worker —
  simple and node-light. The claim is atomic on both backends (`FOR UPDATE SKIP
  LOCKED` on Postgres, `BEGIN IMMEDIATE` on SQLite), so on **Postgres multiple
  workers can safely share the queue**; a very high-throughput deployment would
  still be better served by a dedicated broker.
* The **web console does not yet poll** a running job — it reads the run on load,
  so an in-flight run shows `pending`/`running` until refreshed. Live status in
  the UI is a small follow-up.
* **Findings are a representative, capped sample** for triage (diagnosis exemplars
  are capped). The **run record holds the authoritative totals**, and the
  downloadable `reconciliation.json` holds every difference.
* The metadata store can now run on **Postgres** for multi-node deployments
  (`MAP_DB_DRIVER=postgres`), and data is **isolated per workspace**; SQLite +
  local-filesystem artifacts remain the single-node laptop default. With
  `MAP_EVIDENCE_STORE=s3`, the engine still writes the bundle to `RUNS_DIR` as
  local staging before publishing to the bucket. Note: an earlier step added the
  `organizations` / `workspaces` tables and a `workspace_id` column on the
  existing tables, so a **dev `metadata.sqlite` from before multi-tenancy must be
  re-initialised** (delete the file, or point `MAP_DB_PATH` at a fresh one). The
  identity step is purely **additive** — `users`, `identity_providers`,
  `memberships`, and `sessions` are created idempotently (`CREATE TABLE IF NOT
  EXISTS`) on open, so an existing multi-tenant database picks them up
  automatically with no migration and no change to any existing row.
* **Authentication is off unless `MAP_AUTH_SECRET` is set.** With it unset the
  API is open and the workspace is header-selected — correct for a laptop, **not**
  for the open internet. Set the secret (and front the API with TLS) to require
  SSO + RBAC. The session-signing secret should come from a secrets manager, like
  the connection-secret master key.
* The connection-secret **master key** falls back to a generated
  `<artifacts>/master.key` for laptop use. In a real deployment set
  `MAP_MASTER_KEY` from a secrets manager and never write it to disk.
* No file *upload*: a table pair points at a path the API process can read
  (resolved against `MAP_DATA_ROOT`).
* CORS is permissive for localhost — fine for a laptop MVP, not for the open
  internet.

## Recommended next prompt

> **The engine now does schema-drift detection, declarative assertions,
> partitioned constant-memory execution with a single-pass-identical hash, and
> aggregate/`COUNT(*)` pushdown** — and schema-drift + assertions are already
> reachable through `runReconciliation` (so the CLI and the run path can use
> them). The next step is to **surface these at the product layer**: let a table
> pair persist its `assertions` / `columnRules` / `sourceColumnTypes` /
> `schemaDrift` rules through the API and the console (with the drift + assertion
> findings shown in the run view and folded into the verdict badge), and let a
> large live run **opt into partitioned execution** — the worker fans the key
> space into ranges (one sorted, range-filtered `SELECT` per partition via
> `rangePredicateSQL`), runs them in parallel, and merges with the proven
> byte-identical hash, with the **pushdown pre-gate** short-circuiting an obvious
> row-count/`SUM` mismatch before any rows stream. Then extend the trust story
> outward: a signed, **time-boxed share link** that serves an outside auditor a
> read-only compliance pack + the offline verifier inputs (revocable, audited),
> and **continuous re-verification** — schedule a table pair to re-run on an
> interval, detect a `PASS` regressing to `WARN`/`FAIL` (now including a newly
> dropped column or a newly failing assertion), and record the regression in the
> audit log so a signed-off migration can’t silently rot. Keep the engine, the
> evidence bundle, the determinism guarantee (**partitioned == single pass**), the
> signing + audit guarantees, and **every existing test** exactly as they are;
> test the new rule round-trip through the API, the partitioned live path, the
> share link’s scope/expiry, and that drift is detected + audited.

---

*Migration Assurance Platform · deterministic verification · audit-grade evidence.*

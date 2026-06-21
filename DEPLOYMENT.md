# Deployment

Taking the Migration Assurance Platform from the laptop default (SQLite, local
evidence, no auth, open CORS) to an audit-grade production deployment. Nothing
in the deterministic path changes — verdicts, counts, hashes, and evidence are
identical. Deployment only changes **where state lives**, **who may call**, and
**how evidence is protected**.

## Topology

```
                         ┌─────────────────────────────────────────┐
   browser / CI ──TLS──► │  load balancer (TLS terminate, CORS LB)  │
                         └───────────────┬─────────────────────────┘
                                         │  http (private network)
                 ┌───────────────────────┼───────────────────────┐
                 ▼                                               ▼
        ┌─────────────────┐   shared    ┌─────────────────┐  pulls   ┌──────────────┐
        │  API (N stateless│◄──Postgres─►│  worker (M)     │──live──► │  warehouses   │
        │  replicas)       │             │  drains queue   │  conns   │  (DBX/Oracle/ │
        └────────┬─────────┘             └────────┬────────┘          │   Db2/ODBC…)  │
                 │ writes evidence bundle ◄────────┘                  └──────────────┘
                 ▼
        ┌─────────────────────────────────┐
        │  S3 bucket + Object Lock (WORM) │  signed, immutable evidence
        └─────────────────────────────────┘
```

- **API** (`apps/api/src/index.js`) — stateless HTTP. Scale horizontally; any
  replica serves any request. Holds no run state between requests.
- **Worker** (`apps/api/worker.js`) — drains the pending-run queue and executes
  reconciliations off the request path. On Postgres it claims runs atomically
  (`FOR UPDATE SKIP LOCKED`), so **run M ≥ 1 workers safely**. The worker is the
  only process that decrypts connection secrets and opens warehouse connections.
- **Postgres** — the shared metadata + queue + audit chain + sessions/API-keys.
- **S3 (or S3-compatible)** — the evidence object store with Object Lock.

API and worker are the **same image**, different command.

## Environment matrix

Everything is env-overridable with laptop-friendly defaults (`config.js`).

| Variable | Default | Production |
| --- | --- | --- |
| `PORT` | `4000` | as needed |
| **Metadata DB** | | |
| `MAP_DB_DRIVER` | `sqlite` | `postgres` |
| `MAP_DATABASE_URL` / `DATABASE_URL` | — | `postgres://user:pass@host:5432/map` |
| `MAP_PG_SSL` | — | `true` for managed PG |
| `MAP_PG_POOL_MAX` | `10` | tune per replica |
| (discrete) `MAP_PG_HOST` / `_PORT` / `_USER` / `_PASSWORD` / `_DATABASE` | localhost/5432/postgres/—/map | used if no URL |
| **File data** | | |
| `MAP_DATA_ROOT` | repo root | mount where CSV/JSONL inputs live |
| `MAP_ARTIFACTS_DIR` | `<repo>/artifacts` | local scratch for bundles before publish |
| **Evidence storage** | | |
| `MAP_EVIDENCE_STORE` | `local` | `s3` |
| `MAP_S3_BUCKET` | — | the evidence bucket (Object Lock enabled) |
| `MAP_S3_PREFIX` | `runs` | key prefix |
| `MAP_S3_REGION` / `AWS_REGION` | `us-east-1` | bucket region |
| `MAP_S3_ENDPOINT` | — | set for MinIO / S3-compatible |
| `MAP_S3_FORCE_PATH_STYLE` | auto when endpoint set | `true` for MinIO |
| `MAP_EVIDENCE_LOCK_MODE` | `GOVERNANCE` | **`COMPLIANCE`** for true WORM |
| `MAP_EVIDENCE_RETENTION_DAYS` | `3650` | regulatory retention window |
| **Evidence signing (Ed25519)** | | |
| `MAP_SIGNING_KEY` | auto-gen → `artifacts/signing.key` | base64 PKCS8 DER from secrets mgr |
| `MAP_SIGNING_KEY_ID` | `default` | rotate-friendly key id |
| **Secret encryption (KEK)** | | |
| `MAP_MASTER_KEY` | auto-gen → `artifacts/master.key` | base64 32-byte key from secrets mgr |
| **AuthN / RBAC** | | |
| `MAP_AUTH_SECRET` | — (auth OFF) | set → auth ON, signs session tokens |
| `MAP_AUTH_REQUIRED` | — | `true` forces auth on (random secret if none) |
| `MAP_AUTH_SESSION_TTL` | `43200` (12h) | session lifetime, seconds |
| `MAP_AUTH_CLOCK_SKEW` | `120` | IdP assertion skew tolerance, seconds |
| **HTTP hardening** | | |
| `MAP_CORS_ORIGINS` | open (`*`) | comma-list of exact origins, e.g. `https://app.example.com` |
| `MAP_HSTS` | — | `true` when served over HTTPS |
| `MAP_HSTS_MAX_AGE` | `63072000` (2y) | HSTS max-age |
| **Worker** | | |
| `MAP_WORKER_POLL_MS` | `1000` | queue poll interval |
| **Web (build-time)** | | |
| `VITE_API_URL` | `''` (same origin) | absolute API URL baked into the bundle |

### Generate the keys

```bash
# KEK — base64 32-byte AES-256 master key (envelope-encrypts connection secrets)
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

# Ed25519 signing key — base64 PKCS8 DER (signs every evidence bundle)
node -e "const k=require('crypto').generateKeyPairSync('ed25519');console.log(k.privateKey.export({type:'pkcs8',format:'der'}).toString('base64'))"
```

Store both in a secrets manager; never commit them. **Back up the signing key**
— losing it means new bundles verify under a new key (auditors must re-pin); the
KEK protects connection secrets at rest, so losing it makes saved profiles
undecryptable (re-enter them). Publish the **public** signing key out-of-band so
auditors can pin it (see *Evidence signing* below).

## Deploy steps

1. **Provision** Postgres and the S3 bucket. Enable **Object Lock** on the
   bucket at creation (it cannot be enabled later) and choose
   `COMPLIANCE` mode for true immutability.
2. **Install + migrate.** `npm ci` at the repo root. The schema is created
   idempotently on first `openDb()` — starting the API (or worker) against an
   empty Postgres initialises it; no separate migration step.
3. **Build the web bundle** with the API URL baked in:
   `VITE_API_URL=https://api.example.com npm run build -w @map/web`, then serve
   `apps/web/dist` from your CDN/static host. (`VITE_API_URL` is build-time —
   rebuild to change it.)
4. **Start the API** (`node apps/api/src/index.js`) behind the load balancer,
   N replicas. Liveness: `GET /api/health` (returns `engineVersion` + DB ping).
5. **Start the worker(s)** (`node apps/api/worker.js`), M replicas. On Postgres
   they coordinate via `SKIP LOCKED`; on SQLite run exactly one.
6. **TLS + CORS at the edge.** Terminate TLS at the LB, set `MAP_HSTS=true`, and
   lock `MAP_CORS_ORIGINS` to your console origin(s).

### systemd (API + worker, same unit file shape)

```ini
# /etc/systemd/system/map-api.service
[Service]
WorkingDirectory=/opt/map
ExecStart=/usr/bin/node apps/api/src/index.js
EnvironmentFile=/etc/map/map.env          # all MAP_* vars (0600, root-owned)
Restart=always
User=map
[Install]
WantedBy=multi-user.target
```

The worker unit is identical except
`ExecStart=/usr/bin/node apps/api/worker.js`.

### Docker (one image, two commands)

```dockerfile
FROM node:22-slim
WORKDIR /app
COPY . .
RUN npm ci
# API:    CMD ["node","apps/api/src/index.js"]
# worker: CMD ["node","apps/api/worker.js"]
```

```yaml
# compose sketch
services:
  api:    { image: map, command: node apps/api/src/index.js, env_file: map.env, ports: ["4000:4000"] }
  worker: { image: map, command: node apps/api/worker.js,    env_file: map.env }
```

Optional warehouse drivers (`oracledb`, `mssql`, `ibm_db`, `odbc`,
`@databricks/sql`) are **optional dependencies** loaded lazily — install only the
ones you actually connect to, in the **worker** image. ODBC also needs the system
`unixODBC` driver manager + the vendor ODBC driver present in the image.

## Authentication, RBAC, and provisioning

Auth is **off by default** (open mode: workspace from `X-Workspace-Id`, no
permission checks) so the demo and existing clients are unchanged. Set
`MAP_AUTH_SECRET` (or `MAP_AUTH_REQUIRED=true`) to turn it on. Once on, every data
route needs a Bearer token, the workspace is derived from the principal's
memberships (the header alone is no longer trusted), and RBAC is enforced.

**Roles** (`auth/roles.js`): `owner` > `admin` > `engineer` > `auditor` >
`viewer`. Access is decided by an explicit permission matrix, not by rank.
Auditor is read-only **plus** `evidence:verify` and `audit:read/export`.

**Bootstrap an org + SSO:**

1. Create the organization and workspace
   (`POST /api/organizations`, `POST /api/organizations/:orgId/workspaces`).
2. Register your IdP
   (`POST /api/organizations/:orgId/identity-providers` — OIDC or SAML).
3. Users sign in through SSO, minting a session token:
   `POST /api/auth/oidc/callback` `{ organizationId, idToken }` or
   `POST /api/auth/saml/callback`. `GET /api/auth/me` returns the principal;
   `POST /api/auth/logout` revokes the session.
4. Grant memberships: `POST /api/workspaces/:wsId/members` (you may not grant a
   role at or above your own unless you are the owner). List/remove via
   `GET` / `DELETE /api/workspaces/:wsId/members/:subject`.

**SCIM 2.0** (`/api/scim/v2/Users`, `/api/scim/v2/Groups`) — point your IdP's SCIM
client here to provision users and map role groups automatically. The intended
caller is an API key scoped `scim:manage` (so a standard SCIM client needs no
custom header), or an owner/admin session.

**Scoped API keys** for non-interactive callers (CI, SCIM):
`POST /api/api-keys` with an explicit **scope set** (a subset of the permission
vocabulary — e.g. `["run:create","run:read","evidence:read"]` for a CI pipeline,
or `["scim:manage"]` for a SCIM client). The raw key (`mapk_…`) is shown **once**;
only its sha256 is stored. A key is workspace-bound and authorizes by its scopes,
never by a role. Revoke with `DELETE /api/api-keys/:id`. Managing keys requires
`apikey:manage`; create + revoke are audited.

## Evidence: signing, WORM, and auditor verification

Every run produces a bundle — `reconciliation.json`, `report.html`,
`manifest.json`, `signature.json` — under a per-workspace, per-run prefix.

- **Deterministic hash.** The engine computes the canonical `evidenceHash`
  (`sha256:…`); it is independent of engine choice, storage location, and
  signing.
- **Ed25519 signature.** The service signs that hash and writes `signature.json`
  into the bundle. The **private key never leaves the server** and is never
  written to a bundle — only the public key, signature, and signed hash travel.
- **WORM.** With `MAP_EVIDENCE_STORE=s3` and `MAP_EVIDENCE_LOCK_MODE=COMPLIANCE`,
  bundles are written under Object Lock for `MAP_EVIDENCE_RETENTION_DAYS` —
  immutable even to an account root. This is the property auditors actually test.
- **Offline verification.** Auditors pin the public key from
  `GET /api/signing-key` (`{ alg, keyId, publicKey }`) out-of-band, then verify a
  bundle with no service access using the engine's CLI
  (`packages/verification-engine/bin/verify-evidence.js`), which recomputes the
  hash and checks the signature. In the console, an auditor (role `auditor`) can
  re-verify a run in-browser (`evidence:verify`).
- **Compliance pack.** `GET /api/runs/:id/compliance-pack` exports a
  per-migration pack (control mappings + verdict + signed evidence references)
  for SOX/Basel/RBI/SEBI/GDPR-style reviews; control mappings are managed via
  `POST`/`DELETE /api/table-pairs/:id/controls` (`control:manage`).
- **Audit trail.** Security-relevant actions (profile creation, cutover
  approvals, key management, SCIM changes) append to a workspace audit chain;
  `GET /api/audit` queries it and `audit:export` downloads the full chain for
  offline verification.

## Live warehouses

Live source/target types — `databricks`, `oracle`, `sqlserver`/`mssql`, `db2`,
`odbc` — run through an envelope-encrypted **connection profile**
(`POST /api/connection-profiles`); secrets are decrypted only in the worker to
open the outbound connection and are never returned by any response.
`snowflake` is wired live alongside the others; its driver (`snowflake-sdk`) is
an optional dependency (`npm run drivers snowflake`, also shipped by default). For engines whose collation can't match the
key order, set **`clientSort`** on the side (or `rules.clientSort`) — see
`packages/verification-engine/CONNECTORS.md`.

## Pre-flight checklist

- [ ] `MAP_DB_DRIVER=postgres` with `MAP_DATABASE_URL` + `MAP_PG_SSL=true`.
- [ ] `MAP_MASTER_KEY` and `MAP_SIGNING_KEY` supplied from a secrets manager
      (not the auto-generated `artifacts/*.key` files) and **backed up**.
- [ ] `MAP_EVIDENCE_STORE=s3`, bucket has **Object Lock** enabled,
      `MAP_EVIDENCE_LOCK_MODE=COMPLIANCE`, retention set to policy.
- [ ] Auth on: `MAP_AUTH_SECRET` set; an owner exists; IdP (OIDC/SAML) and/or
      SCIM configured.
- [ ] `MAP_CORS_ORIGINS` locked to the console origin(s); `MAP_HSTS=true`; TLS
      terminates at the LB.
- [ ] At least one worker running; on Postgres, scaled to load.
- [ ] Public signing key published out-of-band for auditors to pin.
- [ ] `GET /api/health` returns `status:"ok"` from every API replica.
- [ ] Only the warehouse drivers you use are installed in the worker image
      (plus unixODBC + vendor driver if using ODBC).

## Scaling notes

- **API**: stateless → add replicas behind the LB. No sticky sessions (tokens
  are self-contained + validated against the shared session store).
- **Worker**: throughput scales with replicas on Postgres (`SKIP LOCKED` claim).
  CPU/memory-bound on large runs; size for the biggest expected table pair,
  especially when `clientSort` materialises a side in memory.
- **Rate limiting**: terminate at the edge/LB (e.g. on `/api/auth/*` and
  `/api/api-keys`). An in-process limiter would be per-replica only, so it's
  intentionally not bolted on here — enforce it where the request first lands.
- **Postgres**: the queue + audit chain are append-heavy; provision IOPS and
  autovacuum accordingly. `MAP_PG_POOL_MAX` per replica × replica count must stay
  under the server's connection limit (use a pooler like PgBouncer if needed).

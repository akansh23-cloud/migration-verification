// db.js
// Schema + open for the metadata store. The schema is portable across both
// drivers (SQLite and Postgres): only TEXT / INTEGER column types, no
// AUTOINCREMENT, no dialect-specific DDL. It is created idempotently on open —
// this doubles as the "clean initialization script."
//
// openDb(config) selects the driver (config.driver: 'sqlite' | 'postgres'),
// applies the schema, ensures the bootstrap organization + workspace exist, and
// returns the async driver. createStore(driver) (store.js) wraps it.
//
// Every tenant row (project, table_pair, run, finding, connection_profile) is
// workspace-scoped via a workspace_id column. findings carry an explicit
// `ordinal` so display order is deterministic on both engines (SQLite's rowid
// has no Postgres equivalent).
//
// Identity is layered on additively: users, identity_providers (per-org SSO
// config), memberships (user × workspace × role — the authorization edge), and
// sessions (server-side records backing revocable bearer tokens). The
// verification path never reads any of these, so determinism is unaffected.

import { createDriver } from './drivers/index.js';
import { DB_CONFIG, DEFAULT_ORG_ID, DEFAULT_WORKSPACE_ID } from './config.js';

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS organizations (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
  id              TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  name            TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  FOREIGN KEY (organization_id) REFERENCES organizations(id)
);

CREATE TABLE IF NOT EXISTS projects (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name         TEXT NOT NULL,
  description  TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
);

CREATE TABLE IF NOT EXISTS table_pairs (
  id                 TEXT PRIMARY KEY,
  workspace_id       TEXT NOT NULL,
  project_id         TEXT NOT NULL,
  name               TEXT NOT NULL,
  source_type        TEXT NOT NULL,
  source_config_json TEXT NOT NULL,
  target_type        TEXT NOT NULL,
  target_config_json TEXT NOT NULL,
  key_columns_json   TEXT NOT NULL,
  rules_json         TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE TABLE IF NOT EXISTS verification_runs (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL,
  project_id        TEXT NOT NULL,
  table_pair_id     TEXT NOT NULL,
  status            TEXT NOT NULL,
  engine            TEXT,
  verdict           TEXT,
  started_at        TEXT,
  completed_at      TEXT,
  error_message     TEXT,
  source_row_count  INTEGER,
  target_row_count  INTEGER,
  matched_rows      INTEGER,
  mismatched_rows   INTEGER,
  missing_rows      INTEGER,
  extra_rows        INTEGER,
  aggregate_failures INTEGER,
  evidence_hash     TEXT,
  rules_hash        TEXT,
  engine_version    TEXT,
  evidence_json_path TEXT,
  report_html_path  TEXT,
  manifest_path     TEXT,
  evidence_signature  TEXT,
  signing_public_key  TEXT,
  signing_key_id      TEXT,
  signature_alg       TEXT,
  signature_json_path TEXT,
  created_at        TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (table_pair_id) REFERENCES table_pairs(id)
);

CREATE TABLE IF NOT EXISTS findings (
  id             TEXT PRIMARY KEY,
  workspace_id   TEXT NOT NULL,
  run_id         TEXT NOT NULL,
  ordinal        INTEGER NOT NULL,
  severity       TEXT,
  type           TEXT,
  column_name    TEXT,
  key_json       TEXT,
  message        TEXT,
  expected_value TEXT,
  actual_value   TEXT,
  diagnosis_json TEXT,
  created_at     TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
  FOREIGN KEY (run_id) REFERENCES verification_runs(id)
);

CREATE TABLE IF NOT EXISTS connection_profiles (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL,
  name             TEXT NOT NULL,
  type             TEXT NOT NULL,
  public_json      TEXT NOT NULL,
  secret_keys_json TEXT NOT NULL,
  secret_envelope  TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
);

-- ---- run schedules (workspace-scoped, per table-pair) ----------------------
-- A schedule fires a table pair's verification on a cadence. It is metadata
-- ONLY: a scheduler tick enqueues a run onto the SAME global worker queue (a
-- pending row in verification_runs) and the existing deterministic worker
-- executes it -- there is NO separate execution path, and a scheduled run
-- produces an identical evidence bundle. kind is 'cron' or 'interval':
-- cron_expr holds a 5-field UTC cron (when kind=cron); interval_ms holds the
-- cadence in ms (when kind=interval). enabled is a portable boolean (0/1).
-- next_run_at is the soonest fire time; the atomic claim advances it past "now"
-- so concurrent ticks cannot double-enqueue. last_run_at records the last firing.
CREATE TABLE IF NOT EXISTS schedules (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  project_id    TEXT NOT NULL,
  table_pair_id TEXT NOT NULL,
  kind          TEXT NOT NULL,
  cron_expr     TEXT,
  interval_ms   INTEGER,
  engine        TEXT,
  enabled       INTEGER NOT NULL,
  next_run_at   TEXT,
  last_run_at   TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (table_pair_id) REFERENCES table_pairs(id)
);

-- ---- outbound event bus + redaction policy --------------------------------
-- The platform-wide OUTBOUND policy for a workspace. reveal_exemplars is a
-- portable boolean (0/1) and defaults to ABSENT => masked: raw finding cell data
-- (expected/actual/key) leaves the platform only when a workspace explicitly
-- opts in. This single flag governs ALL external surfaces (webhooks now;
-- notifications/exports later). Toggling it is RBAC-gated + audited.
CREATE TABLE IF NOT EXISTS workspace_outbound_settings (
  workspace_id     TEXT PRIMARY KEY,
  reveal_exemplars INTEGER NOT NULL,
  updated_at       TEXT NOT NULL,
  updated_by       TEXT,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
);

-- A workspace-scoped webhook subscription. events_json is a JSON array of event
-- types (or ["*"]) the endpoint wants. enabled is a portable boolean (0/1);
-- max_attempts caps delivery retries. The url is a destination, never a secret.
CREATE TABLE IF NOT EXISTS webhook_subscriptions (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  url           TEXT NOT NULL,
  events_json   TEXT NOT NULL,
  enabled       INTEGER NOT NULL,
  max_attempts  INTEGER NOT NULL,
  created_by    TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
);

-- The OUTBOUND EVENT primitive: an immutable, signed event built ONCE per
-- (run, type). id is DETERMINISTIC (evt_<sha256(runId:type)>) so re-emitting the
-- same run is idempotent. payload_json is the already-redacted body that left the
-- platform; signature is Ed25519 over "<signed_ts>.<payload_json>" using the F2
-- evidence-signing keyset, so a recipient verifies it with the published public
-- key. reveal_mode records whether exemplars were masked or revealed.
CREATE TABLE IF NOT EXISTS outbound_events (
  id              TEXT PRIMARY KEY,
  workspace_id    TEXT NOT NULL,
  type            TEXT NOT NULL,
  run_id          TEXT,
  table_pair_id   TEXT,
  verdict         TEXT,
  reveal_mode     TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  payload_hash    TEXT NOT NULL,
  signature       TEXT NOT NULL,
  signature_keyid TEXT NOT NULL,
  signature_alg   TEXT NOT NULL,
  signed_ts       TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
);

-- One logical delivery per (event, subscription). idempotency_key is UNIQUE per
-- workspace, so a re-emit / re-claim can NEVER create a duplicate logical
-- delivery; retries UPDATE this row (status + attempts + next_attempt_at). The
-- same idempotency_key is sent to the recipient so it can dedupe too. status:
-- pending -> delivering -> delivered | failed (retryable) | exhausted.
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id               TEXT PRIMARY KEY,
  workspace_id     TEXT NOT NULL,
  event_id         TEXT NOT NULL,
  subscription_id  TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  status           TEXT NOT NULL,
  attempts         INTEGER NOT NULL,
  max_attempts     INTEGER NOT NULL,
  next_attempt_at  TEXT,
  last_status_code INTEGER,
  last_error       TEXT,
  delivered_at     TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  UNIQUE (workspace_id, idempotency_key),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
  FOREIGN KEY (event_id) REFERENCES outbound_events(id),
  FOREIGN KEY (subscription_id) REFERENCES webhook_subscriptions(id)
);

-- ---- identity + RBAC (additive; the verification path never reads these) ----

-- A human principal. Identified by a stable subject within an identity provider
-- (the IdP's 'sub' for OIDC or NameID for SAML). email is informational.
CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,
  subject     TEXT NOT NULL,
  email       TEXT,
  name        TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  UNIQUE (subject)
);

-- An SSO identity provider configured for an organization. protocol is 'oidc'
-- or 'saml'; config_json holds the protocol-specific verification material
-- (issuer + audience + signing key/cert). No secrets-at-rest concern: these are
-- public verification keys/certs, not credentials.
CREATE TABLE IF NOT EXISTS identity_providers (
  id              TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  name            TEXT NOT NULL,
  protocol        TEXT NOT NULL,
  config_json     TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  FOREIGN KEY (organization_id) REFERENCES organizations(id)
);

-- A user's role within a single workspace. This is the authorization edge: a
-- principal can only reach a workspace it has a membership in, with exactly the
-- permissions its role grants. role is one of owner/admin/engineer/auditor/viewer.
CREATE TABLE IF NOT EXISTS memberships (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  role         TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  UNIQUE (user_id, workspace_id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
);

-- A server-side session backing a bearer token. The token itself is signed
-- (HMAC over the server secret) AND looked up here, so a session can be revoked
-- (logout) before it expires. token_hash is a SHA-256 of the random token id;
-- the raw token is never stored.
CREATE TABLE IF NOT EXISTS sessions (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  token_hash    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  revoked_at    TEXT,
  UNIQUE (token_hash),
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_workspaces_org ON workspaces(organization_id);
CREATE INDEX IF NOT EXISTS idx_projects_workspace ON projects(workspace_id);
CREATE INDEX IF NOT EXISTS idx_table_pairs_workspace ON table_pairs(workspace_id);
CREATE INDEX IF NOT EXISTS idx_table_pairs_project ON table_pairs(project_id);
CREATE INDEX IF NOT EXISTS idx_runs_workspace ON verification_runs(workspace_id);
CREATE INDEX IF NOT EXISTS idx_runs_project ON verification_runs(project_id);
CREATE INDEX IF NOT EXISTS idx_runs_table_pair ON verification_runs(table_pair_id);
CREATE INDEX IF NOT EXISTS idx_runs_status ON verification_runs(status);
CREATE INDEX IF NOT EXISTS idx_findings_workspace ON findings(workspace_id);
CREATE INDEX IF NOT EXISTS idx_findings_run ON findings(run_id);
CREATE INDEX IF NOT EXISTS idx_profiles_workspace ON connection_profiles(workspace_id);
CREATE INDEX IF NOT EXISTS idx_schedules_workspace ON schedules(workspace_id);
CREATE INDEX IF NOT EXISTS idx_schedules_table_pair ON schedules(table_pair_id);
CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_subscriptions_workspace ON webhook_subscriptions(workspace_id);
CREATE INDEX IF NOT EXISTS idx_outbound_events_workspace ON outbound_events(workspace_id);
CREATE INDEX IF NOT EXISTS idx_outbound_events_run ON outbound_events(run_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_workspace ON webhook_deliveries(workspace_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_subscription ON webhook_deliveries(subscription_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_event ON webhook_deliveries(event_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_due ON webhook_deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_idps_org ON identity_providers(organization_id);
CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id);
CREATE INDEX IF NOT EXISTS idx_memberships_workspace ON memberships(workspace_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token_hash);

-- ---- immutable audit log (append-only + hash-chained; tamper-evident) ------
-- Every security- and verdict-relevant action is recorded here as an entry in
-- a PER-WORKSPACE hash chain: each row's hash is sha256 over a canonical
-- projection of the entry PLUS the previous entry's hash (prev_hash), so any
-- edit or deletion breaks the chain and is detectable on verify. The store
-- exposes append + read ONLY -- there is deliberately no UPDATE or DELETE path,
-- and no API route mutates this table. seq is a per-workspace monotonic
-- counter (1-based); the first entry chains from a fixed genesis hash.
CREATE TABLE IF NOT EXISTS audit_log (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  seq           INTEGER NOT NULL,
  actor_type    TEXT NOT NULL,
  actor_id      TEXT,
  actor_subject TEXT,
  action        TEXT NOT NULL,
  target_type   TEXT,
  target_id     TEXT,
  metadata_json TEXT,
  prev_hash     TEXT NOT NULL,
  hash          TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  UNIQUE (workspace_id, seq),
  UNIQUE (hash),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
);

CREATE INDEX IF NOT EXISTS idx_audit_workspace_seq ON audit_log(workspace_id, seq);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action);
CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_log(target_type, target_id);

-- ---- API keys (scoped, revocable; for CI / automation + SCIM provisioning) --
-- A workspace-scoped bearer credential for non-interactive callers. The raw key
-- is shown ONCE at creation; only a sha256 of it is stored (like session
-- tokens), so a DB leak yields no usable key. scopes_json is the explicit subset
-- of permissions the key may exercise -- a key authorizes by its scopes, never
-- by a role. Revoking sets revoked_at (the key is then rejected at auth time).
CREATE TABLE IF NOT EXISTS api_keys (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  name          TEXT NOT NULL,
  prefix        TEXT NOT NULL,
  key_hash      TEXT NOT NULL,
  scopes_json   TEXT NOT NULL,
  created_by    TEXT,
  created_at    TEXT NOT NULL,
  last_used_at  TEXT,
  revoked_at    TEXT,
  UNIQUE (key_hash),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
);

-- ---- regulatory control mapping --------------------------------------------
-- Maps a migration (a table pair) to named controls in a compliance framework
-- (e.g. SOX, BASEL, RBI, SEBI, GDPR). This is attestation metadata that travels
-- in the compliance pack; it NEVER affects a verdict, count, hash, or evidence.
-- Idempotent per (workspace, table_pair, framework, control_id).
CREATE TABLE IF NOT EXISTS control_mappings (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  table_pair_id TEXT NOT NULL,
  framework     TEXT NOT NULL,
  control_id    TEXT NOT NULL,
  control_name  TEXT,
  note          TEXT,
  created_by    TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE (workspace_id, table_pair_id, framework, control_id),
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
  FOREIGN KEY (table_pair_id) REFERENCES table_pairs(id)
);

CREATE INDEX IF NOT EXISTS idx_api_keys_workspace ON api_keys(workspace_id);
CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
CREATE INDEX IF NOT EXISTS idx_controls_workspace ON control_mappings(workspace_id);
CREATE INDEX IF NOT EXISTS idx_controls_table_pair ON control_mappings(table_pair_id);
`;

// Create the bootstrap organization + workspace if absent. Idempotent via an
// existence check (portable across both drivers).
export async function ensureDefaults(driver) {
  const now = new Date().toISOString();
  if (!(await driver.get('SELECT id FROM organizations WHERE id = ?', [DEFAULT_ORG_ID]))) {
    await driver.run(
      'INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?,?,?,?)',
      [DEFAULT_ORG_ID, 'Default Organization', now, now]
    );
  }
  if (!(await driver.get('SELECT id FROM workspaces WHERE id = ?', [DEFAULT_WORKSPACE_ID]))) {
    await driver.run(
      'INSERT INTO workspaces (id, organization_id, name, created_at, updated_at) VALUES (?,?,?,?,?)',
      [DEFAULT_WORKSPACE_ID, DEFAULT_ORG_ID, 'Default Workspace', now, now]
    );
  }
}

/**
 * Open the metadata database.
 * @param {object|string} [config]  driver config; a string/undefined is treated
 *   as a SQLite file path (':memory:' default) for convenience and back-compat.
 * @returns {Promise<object>} the async driver (schema applied, defaults ensured)
 */
export async function openDb(config = DB_CONFIG) {
  const cfg = (config == null || typeof config === 'string')
    ? { driver: 'sqlite', url: config ?? DB_CONFIG.url }
    : config;
  const driver = await createDriver(cfg);
  await driver.exec(SCHEMA_SQL);
  await ensureDefaults(driver);
  return driver;
}

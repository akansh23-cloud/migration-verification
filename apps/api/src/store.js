// store.js
// All metadata reads/writes in one place. createStore(driver) returns an async
// repository over the tables. The contract (method names, parameters, returned
// shapes, and the public projections) is identical regardless of which driver
// backs it — SQLite (dev) or Postgres (production). It is async because
// Postgres has no synchronous client; SQLite calls resolve immediately.
//
// MULTI-TENANCY. Every store instance is bound to a workspace. Reads filter by
// workspace_id and writes stamp it, so a query can never cross a tenant
// boundary; fetch-by-id of another workspace's row returns null. Call
// store.forWorkspace(id) to get a handle scoped to a different workspace. The
// run queue (claimNextRun/pendingRunCount) is the one cross-cutting concern: it
// is intentionally unscoped so a single background worker drains every tenant's
// runs, then scopes all per-run reads/writes to that run's workspace.
//
// Public projections shape rows into camelCase API objects and — critically —
// run connection configs through redactConfig so credentials never escape.
// SQL uses '?' placeholders for driver portability; aggregate counts are CAST
// to INTEGER so Postgres bigints arrive as JS numbers like SQLite's.

import crypto from 'node:crypto';
import { redactConfig, splitSecrets, deepMergeSecrets } from './redact.js';
import { encryptSecret, decryptSecret } from './crypto.js';
import { relativeToRoot, DEFAULT_WORKSPACE_ID } from './config.js';
import { computeEntryHash, GENESIS_PREV, verifyChain, stableStringify } from './audit.js';
import { computeNextRunAt } from './schedule.js';

function nowIso() { return new Date().toISOString(); }
function genId(prefix) {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}
function parse(json, fallback) {
  if (json == null) return fallback;
  try { return JSON.parse(json); } catch { return fallback; }
}

// The compliance pack content fingerprint: sha256 over a canonical (sorted-key)
// JSON of the verification SUBSTANCE only, so the same run + the same control
// mappings always produce the same packHash regardless of when it is exported.
export const COMPLIANCE_PACK_SCHEMA = 'map.compliance-pack/v1';
function computePackHash(content) {
  return 'sha256:' + crypto.createHash('sha256').update(stableStringify(content), 'utf8').digest('hex');
}

const PROJECT_STATS_SELECT = `
  SELECT p.*,
    (SELECT CAST(COUNT(*) AS INTEGER) FROM table_pairs tp WHERE tp.project_id = p.id) AS table_pair_count,
    (SELECT CAST(COUNT(*) AS INTEGER) FROM verification_runs r WHERE r.project_id = p.id) AS run_count,
    (SELECT CAST(COUNT(*) AS INTEGER) FROM verification_runs r WHERE r.project_id = p.id AND r.verdict = 'PASS') AS pass_count,
    (SELECT CAST(COUNT(*) AS INTEGER) FROM verification_runs r WHERE r.project_id = p.id AND r.verdict = 'FAIL') AS fail_count,
    (SELECT MAX(r.created_at) FROM verification_runs r WHERE r.project_id = p.id) AS latest_run_at
  FROM projects p`;

export function createStore(driver, { workspaceId = DEFAULT_WORKSPACE_ID } = {}) {
  const ws = workspaceId;

  const store = {
    driver,
    workspaceId: ws,

    // Return a handle scoped to a different workspace (same driver/connection).
    forWorkspace(id) { return createStore(driver, { workspaceId: id }); },

    async ping() { return driver.ping(); },

    // ---------- organizations (tenancy admin; not workspace-scoped) ----------
    async createOrganization({ name }) {
      const id = genId('org');
      const ts = nowIso();
      await driver.run('INSERT INTO organizations (id, name, created_at, updated_at) VALUES (?,?,?,?)', [id, name, ts, ts]);
      return this.getOrganization(id);
    },
    async getOrganization(id) {
      return (await driver.get('SELECT * FROM organizations WHERE id = ?', [id])) || null;
    },
    async listOrganizations() {
      return driver.all('SELECT * FROM organizations ORDER BY created_at DESC', []);
    },

    // ---------- workspaces (tenancy admin; not workspace-scoped) ----------
    async createWorkspace(organizationId, { name }) {
      const id = genId('ws');
      const ts = nowIso();
      await driver.run(
        'INSERT INTO workspaces (id, organization_id, name, created_at, updated_at) VALUES (?,?,?,?,?)',
        [id, organizationId, name, ts, ts]
      );
      return this.getWorkspace(id);
    },
    async getWorkspace(id) {
      return (await driver.get('SELECT * FROM workspaces WHERE id = ?', [id])) || null;
    },
    async listWorkspaces(organizationId) {
      return driver.all('SELECT * FROM workspaces WHERE organization_id = ? ORDER BY created_at DESC', [organizationId]);
    },

    // ---------- identity: users (not workspace-scoped; a user spans workspaces) ----------
    // Upsert by IdP subject: SSO sign-in finds-or-creates the principal, then
    // refreshes the informational email/name. The subject is the stable key.
    async upsertUserBySubject({ subject, email = null, name = null }) {
      const existing = await driver.get('SELECT * FROM users WHERE subject = ?', [subject]);
      const ts = nowIso();
      if (existing) {
        await driver.run(
          'UPDATE users SET email = ?, name = ?, updated_at = ? WHERE id = ?',
          [email ?? existing.email ?? null, name ?? existing.name ?? null, ts, existing.id]
        );
        return this.getUser(existing.id);
      }
      const id = genId('user');
      await driver.run(
        'INSERT INTO users (id, subject, email, name, created_at, updated_at) VALUES (?,?,?,?,?,?)',
        [id, subject, email, name, ts, ts]
      );
      return this.getUser(id);
    },
    async getUser(id) {
      return (await driver.get('SELECT * FROM users WHERE id = ?', [id])) || null;
    },
    async getUserBySubject(subject) {
      return (await driver.get('SELECT * FROM users WHERE subject = ?', [subject])) || null;
    },

    // ---------- identity: providers (per-organization SSO config) ----------
    async createIdentityProvider(organizationId, { name, protocol, config = {} }) {
      const id = genId('idp');
      const ts = nowIso();
      await driver.run(
        'INSERT INTO identity_providers (id, organization_id, name, protocol, config_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
        [id, organizationId, name, String(protocol).toLowerCase(), JSON.stringify(config), ts, ts]
      );
      return this.getIdentityProvider(id);
    },
    async getIdentityProvider(id) {
      return (await driver.get('SELECT * FROM identity_providers WHERE id = ?', [id])) || null;
    },
    async listIdentityProviders(organizationId) {
      return driver.all('SELECT * FROM identity_providers WHERE organization_id = ? ORDER BY created_at DESC', [organizationId]);
    },

    // ---------- identity: memberships (user × workspace × role) ----------
    // The authorization edge. Upsert so re-granting updates the role in place.
    async upsertMembership({ userId, workspaceId, role }) {
      const existing = await driver.get(
        'SELECT * FROM memberships WHERE user_id = ? AND workspace_id = ?',
        [userId, workspaceId]
      );
      const ts = nowIso();
      if (existing) {
        await driver.run('UPDATE memberships SET role = ?, updated_at = ? WHERE id = ?', [role, ts, existing.id]);
        return driver.get('SELECT * FROM memberships WHERE id = ?', [existing.id]);
      }
      const id = genId('mem');
      await driver.run(
        'INSERT INTO memberships (id, user_id, workspace_id, role, created_at, updated_at) VALUES (?,?,?,?,?,?)',
        [id, userId, workspaceId, role, ts, ts]
      );
      return driver.get('SELECT * FROM memberships WHERE id = ?', [id]);
    },
    // The single most security-relevant read: a user's role in ONE workspace.
    // Returns the role string or null if the user is not a member (no access).
    async getMembershipRole(userId, workspaceId) {
      const row = await driver.get(
        'SELECT role FROM memberships WHERE user_id = ? AND workspace_id = ?',
        [userId, workspaceId]
      );
      return row ? row.role : null;
    },
    async listMembershipsForUser(userId) {
      return driver.all(
        `SELECT m.*, w.name AS workspace_name
           FROM memberships m
           LEFT JOIN workspaces w ON w.id = m.workspace_id
          WHERE m.user_id = ? ORDER BY m.created_at ASC`,
        [userId]
      );
    },
    async listMembershipsForWorkspace(workspaceId) {
      return driver.all(
        `SELECT m.*, u.subject AS user_subject, u.email AS user_email, u.name AS user_name
         FROM memberships m JOIN users u ON u.id = m.user_id
         WHERE m.workspace_id = ? ORDER BY m.created_at ASC`,
        [workspaceId]
      );
    },
    async removeMembership(userId, workspaceId) {
      const res = await driver.run(
        'DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?',
        [userId, workspaceId]
      );
      return res.changes > 0;
    },
    // Count owners in a workspace (so we never remove/downgrade the last owner).
    async countWorkspaceOwners(workspaceId) {
      const row = await driver.get(
        "SELECT CAST(COUNT(*) AS INTEGER) AS n FROM memberships WHERE workspace_id = ? AND role = 'owner'",
        [workspaceId]
      );
      return row.n;
    },

    // ---------- identity: sessions (revocable bearer tokens) ----------
    // `id` is supplied by the caller (the auth route) so the minted token can
    // embed it; the token's hash is what we store and look up by.
    async createSession({ id, userId, tokenHash, expiresAt }) {
      const sid = id || genId('sess');
      await driver.run(
        'INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, revoked_at) VALUES (?,?,?,?,?,NULL)',
        [sid, userId, tokenHash, nowIso(), expiresAt]
      );
      return driver.get('SELECT * FROM sessions WHERE id = ?', [sid]);
    },
    async getSessionByTokenHash(tokenHash) {
      return (await driver.get('SELECT * FROM sessions WHERE token_hash = ?', [tokenHash])) || null;
    },
    async revokeSession(id) {
      const res = await driver.run(
        'UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
        [nowIso(), id]
      );
      return res.changes > 0;
    },

    // ---------- projects ----------
    async createProject({ name, description = null }) {
      const id = genId('proj');
      const ts = nowIso();
      await driver.run(
        'INSERT INTO projects (id, workspace_id, name, description, created_at, updated_at) VALUES (?,?,?,?,?,?)',
        [id, ws, name, description, ts, ts]
      );
      return this.getProject(id);
    },
    async listProjects() {
      return driver.all(PROJECT_STATS_SELECT + ' WHERE p.workspace_id = ? ORDER BY p.created_at DESC', [ws]);
    },
    async getProject(id) {
      return (await driver.get(PROJECT_STATS_SELECT + ' WHERE p.id = ? AND p.workspace_id = ?', [id, ws])) || null;
    },

    // ---------- table pairs ----------
    async createTablePair(projectId, { name, source, target, keyColumns = [], rules = {} }) {
      const id = genId('tp');
      const ts = nowIso();
      await driver.run(
        `INSERT INTO table_pairs
          (id, workspace_id, project_id, name, source_type, source_config_json, target_type, target_config_json, key_columns_json, rules_json, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          id, ws, projectId, name,
          String(source.type), JSON.stringify(source),
          String(target.type), JSON.stringify(target),
          JSON.stringify(keyColumns), JSON.stringify(rules),
          ts, ts,
        ]
      );
      return this.getTablePair(id);
    },
    async listTablePairs(projectId) {
      return driver.all(
        'SELECT * FROM table_pairs WHERE project_id = ? AND workspace_id = ? ORDER BY created_at DESC',
        [projectId, ws]
      );
    },
    async getTablePair(id) {
      return (await driver.get('SELECT * FROM table_pairs WHERE id = ? AND workspace_id = ?', [id, ws])) || null;
    },

    // ---------- runs ----------
    async createRun({ projectId, tablePairId, status = 'pending', startedAt = null, engine = null }) {
      const id = genId('run');
      const started = startedAt ?? (status === 'running' ? nowIso() : null);
      await driver.run(
        'INSERT INTO verification_runs (id, workspace_id, project_id, table_pair_id, status, engine, started_at, created_at) VALUES (?,?,?,?,?,?,?,?)',
        [id, ws, projectId, tablePairId, status, engine, started, nowIso()]
      );
      return this.getRun(id);
    },
    // Atomically claim the oldest pending run across ALL workspaces, moving it
    // pending -> running. On Postgres this is SELECT ... FOR UPDATE SKIP LOCKED;
    // on SQLite the transaction is BEGIN IMMEDIATE. Returns the claimed run row
    // (carrying workspace_id so the worker can scope the rest), or null.
    async claimNextRun() {
      const claimedId = await driver.transaction(async (tx) => {
        const pending = await tx.get(
          `SELECT id FROM verification_runs WHERE status = 'pending' ORDER BY created_at ASC, id ASC LIMIT 1 ${tx.forUpdateSkipLocked}`
        );
        if (!pending) return null;
        const res = await tx.run(
          "UPDATE verification_runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'pending'",
          [nowIso(), pending.id]
        );
        return res.changes === 1 ? pending.id : null;
      });
      return claimedId ? this._getRunAnyWorkspace(claimedId) : null;
    },
    async pendingRunCount() {
      const row = await driver.get("SELECT CAST(COUNT(*) AS INTEGER) AS n FROM verification_runs WHERE status = 'pending'", []);
      return row.n;
    },
    // Re-queue runs orphaned in 'running'. A worker moves a run pending ->
    // running atomically (claimNextRun) and only ever leaves 'running' by
    // completing or failing it. If that worker crashes, restarts, or is killed
    // mid-run, the row is stranded in 'running' forever — claimNextRun only
    // looks at 'pending', so nothing ever picks it up again. This resets any
    // run whose claim (started_at) is older than `maxAgeMs` back to 'pending'
    // so the queue re-executes it. The verification is deterministic and the
    // bundle is written atomically at completion, so re-running an orphan is
    // safe and yields the same evidenceHash. GLOBAL across workspaces, like the
    // queue itself. ISO-8601 timestamps compare lexicographically, so the string
    // comparison is correct on both SQLite and Postgres. Returns the count reset.
    async recoverStaleRuns(maxAgeMs = 15 * 60 * 1000) {
      const cutoff = new Date(Date.now() - maxAgeMs).toISOString();
      const res = await driver.run(
        "UPDATE verification_runs SET status = 'pending', started_at = NULL WHERE status = 'running' AND (started_at IS NULL OR started_at < ?)",
        [cutoff]
      );
      return res.changes || 0;
    },
    async completeRun(id, r) {
      await driver.run(
        `UPDATE verification_runs SET
           status = ?, verdict = ?, completed_at = ?, error_message = NULL,
           source_row_count = ?, target_row_count = ?, matched_rows = ?, mismatched_rows = ?,
           missing_rows = ?, extra_rows = ?, aggregate_failures = ?,
           evidence_hash = ?, rules_hash = ?, engine_version = ?,
           evidence_json_path = ?, report_html_path = ?, manifest_path = ?,
           evidence_signature = ?, signing_public_key = ?, signing_key_id = ?,
           signature_alg = ?, signature_json_path = ?
         WHERE id = ? AND workspace_id = ?`,
        [
          'completed', r.verdict, r.completedAt ?? nowIso(),
          r.sourceRowCount, r.targetRowCount, r.matchedRows, r.mismatchedRows,
          r.missingRows, r.extraRows, r.aggregateFailures,
          r.evidenceHash ?? null, r.rulesHash ?? null, r.engineVersion ?? null,
          r.evidenceJsonPath, r.reportHtmlPath, r.manifestPath,
          r.evidenceSignature ?? null, r.signingPublicKey ?? null, r.signingKeyId ?? null,
          r.signatureAlg ?? null, r.signatureJsonPath ?? null,
          id, ws,
        ]
      );
      return this.getRun(id);
    },
    async failRun(id, message) {
      await driver.run(
        'UPDATE verification_runs SET status = ?, verdict = ?, completed_at = ?, error_message = ? WHERE id = ? AND workspace_id = ?',
        ['failed', 'ERROR', nowIso(), String(message).slice(0, 2000), id, ws]
      );
      return this.getRun(id);
    },
    async getRun(id) {
      return (await driver.get('SELECT * FROM verification_runs WHERE id = ? AND workspace_id = ?', [id, ws])) || null;
    },
    // Internal: fetch a run regardless of workspace (worker queue plumbing only).
    async _getRunAnyWorkspace(id) {
      return (await driver.get('SELECT * FROM verification_runs WHERE id = ?', [id])) || null;
    },
    async listRuns(projectId) {
      return driver.all(
        'SELECT * FROM verification_runs WHERE project_id = ? AND workspace_id = ? ORDER BY created_at DESC',
        [projectId, ws]
      );
    },
    async listRunsByTablePair(tablePairId, limit = 5) {
      return driver.all(
        'SELECT * FROM verification_runs WHERE table_pair_id = ? AND workspace_id = ? ORDER BY created_at DESC LIMIT ?',
        [tablePairId, ws, limit]
      );
    },
    // Read-side run history for ONE table pair: a paginated, newest-first list of
    // runs carrying the STORED authoritative totals (verdict, counts, evidence
    // hash, timestamps) exactly as the engine persisted them. This NEVER
    // recomputes or re-derives a number — it reads verification_runs and the
    // projection (publicRun) only surfaces stored columns. A secondary `id DESC`
    // tiebreaker keeps ordering deterministic when created_at collides.
    async listRunHistory(tablePairId, { limit = 20, offset = 0 } = {}) {
      const lim = Math.max(1, Math.min(Number(limit) || 20, 200));
      const off = Math.max(0, Number(offset) || 0);
      return driver.all(
        'SELECT * FROM verification_runs WHERE table_pair_id = ? AND workspace_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
        [tablePairId, ws, lim, off]
      );
    },
    async countRunsByTablePair(tablePairId) {
      const row = await driver.get(
        'SELECT CAST(COUNT(*) AS INTEGER) AS n FROM verification_runs WHERE table_pair_id = ? AND workspace_id = ?',
        [tablePairId, ws]
      );
      return row.n;
    },

    // ---------- findings ----------
    async insertFindings(runId, findings) {
      const ts = nowIso();
      await driver.transaction(async (tx) => {
        let ordinal = 0;
        for (const f of findings) {
          await tx.run(
            `INSERT INTO findings
              (id, workspace_id, run_id, ordinal, severity, type, column_name, key_json, message, expected_value, actual_value, diagnosis_json, created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [
              genId('find'), ws, runId, ordinal++,
              f.severity ?? null, f.type ?? null, f.column ?? null,
              f.key ?? null, f.message ?? null,
              f.expectedValue ?? null, f.actualValue ?? null,
              f.diagnosis != null ? JSON.stringify(f.diagnosis) : null,
              ts,
            ]
          );
        }
      });
    },
    async listFindings(runId) {
      return driver.all(
        'SELECT * FROM findings WHERE run_id = ? AND workspace_id = ? ORDER BY ordinal ASC',
        [runId, ws]
      );
    },

    // ---------- schedules (workspace-scoped, per table-pair) ----------
    // A schedule enqueues a run for its table pair on a cadence. It never runs
    // the engine itself: claimDueSchedule (below) advances the schedule and the
    // scheduler tick creates a normal 'pending' run, which the existing worker
    // executes deterministically. enabled is stored as 0/1 for portability.
    async createSchedule({ projectId, tablePairId, kind, cronExpr = null, intervalMs = null, engine = null, enabled = true, nextRunAt = null }) {
      const id = genId('sch');
      const ts = nowIso();
      await driver.run(
        `INSERT INTO schedules
           (id, workspace_id, project_id, table_pair_id, kind, cron_expr, interval_ms, engine, enabled, next_run_at, last_run_at, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          id, ws, projectId, tablePairId, String(kind), cronExpr,
          intervalMs == null ? null : Math.floor(intervalMs), engine,
          enabled ? 1 : 0, nextRunAt ?? null, null, ts, ts,
        ]
      );
      return this.getSchedule(id);
    },
    async getSchedule(id) {
      return (await driver.get('SELECT * FROM schedules WHERE id = ? AND workspace_id = ?', [id, ws])) || null;
    },
    async listSchedules(tablePairId = null) {
      if (tablePairId) {
        return driver.all(
          'SELECT * FROM schedules WHERE workspace_id = ? AND table_pair_id = ? ORDER BY created_at DESC',
          [ws, tablePairId]
        );
      }
      return driver.all('SELECT * FROM schedules WHERE workspace_id = ? ORDER BY created_at DESC', [ws]);
    },
    // Patch a subset of mutable fields (the route decides which). Unknown keys are
    // ignored; `enabled` is coerced to 0/1. Always bumps updated_at.
    async updateSchedule(id, fields = {}) {
      const existing = await this.getSchedule(id);
      if (!existing) return null;
      const COLUMN = { kind: 'kind', cronExpr: 'cron_expr', intervalMs: 'interval_ms', engine: 'engine', nextRunAt: 'next_run_at', lastRunAt: 'last_run_at' };
      const sets = [];
      const params = [];
      for (const [key, col] of Object.entries(COLUMN)) {
        if (key in fields) {
          let v = fields[key];
          if (key === 'intervalMs' && v != null) v = Math.floor(v);
          sets.push(`${col} = ?`);
          params.push(v ?? null);
        }
      }
      if ('enabled' in fields) { sets.push('enabled = ?'); params.push(fields.enabled ? 1 : 0); }
      sets.push('updated_at = ?'); params.push(nowIso());
      params.push(id, ws);
      await driver.run(`UPDATE schedules SET ${sets.join(', ')} WHERE id = ? AND workspace_id = ?`, params);
      return this.getSchedule(id);
    },
    // Atomically claim the soonest DUE, enabled schedule across ALL workspaces.
    // GLOBAL like the run queue (claimNextRun): one scheduler drains every
    // tenant. The claim advances next_run_at strictly past `now` (and stamps
    // last_run_at) INSIDE the transaction, guarded by a WHERE that pins the old
    // next_run_at, so two concurrent ticks cannot both win the same schedule —
    // the idempotent claim that prevents double-enqueue. On Postgres the SELECT
    // uses FOR UPDATE SKIP LOCKED; on SQLite the writer is serialised by BEGIN
    // IMMEDIATE. ISO-8601 timestamps compare lexicographically, so next_run_at
    // <= now is correct on both engines. Returns the claimed schedule row
    // (carrying workspace_id so the caller scopes the enqueue), or null. The
    // caller enqueues exactly one run via the SAME createRun path the HTTP
    // trigger uses; the deterministic worker then produces an identical bundle.
    async claimDueSchedule(now = nowIso()) {
      return driver.transaction(async (tx) => {
        const due = await tx.get(
          `SELECT * FROM schedules
            WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
            ORDER BY next_run_at ASC, id ASC LIMIT 1 ${tx.forUpdateSkipLocked}`,
          [now]
        );
        if (!due) return null;
        // Compute the next fire strictly after `now`. For a valid spec this is
        // always > now (interval: now+ms; cron: next minute after now). A cron
        // with no match in the horizon yields null -> stop firing until it is
        // reconfigured, so the schedule can never be re-claimed every tick.
        let next = computeNextRunAt(due, now);
        if (next == null || next <= now) next = null;
        const res = await tx.run(
          'UPDATE schedules SET next_run_at = ?, last_run_at = ?, updated_at = ? WHERE id = ? AND enabled = 1 AND next_run_at = ?',
          [next, now, now, due.id, due.next_run_at]
        );
        return res.changes === 1 ? due : null;
      });
    },

    // ---------- outbound: per-workspace reveal policy ----------
    // Absent row => masked (the secure default). reveal_exemplars is the single
    // opt-in that lets raw finding cell data leave the platform on ANY surface.
    async getOutboundRevealExemplars() {
      const row = await driver.get('SELECT reveal_exemplars FROM workspace_outbound_settings WHERE workspace_id = ?', [ws]);
      return !!(row && row.reveal_exemplars);
    },
    async getOutboundSettings() {
      const row = await driver.get('SELECT * FROM workspace_outbound_settings WHERE workspace_id = ?', [ws]);
      return {
        workspaceId: ws,
        revealExemplars: !!(row && row.reveal_exemplars),
        updatedAt: row?.updated_at ?? null,
        updatedBy: row?.updated_by ?? null,
      };
    },
    async setOutboundRevealExemplars(reveal, updatedBy = null) {
      const ts = nowIso();
      const existing = await driver.get('SELECT workspace_id FROM workspace_outbound_settings WHERE workspace_id = ?', [ws]);
      if (existing) {
        await driver.run('UPDATE workspace_outbound_settings SET reveal_exemplars = ?, updated_at = ?, updated_by = ? WHERE workspace_id = ?', [reveal ? 1 : 0, ts, updatedBy, ws]);
      } else {
        await driver.run('INSERT INTO workspace_outbound_settings (workspace_id, reveal_exemplars, updated_at, updated_by) VALUES (?,?,?,?)', [ws, reveal ? 1 : 0, ts, updatedBy]);
      }
      return this.getOutboundSettings();
    },

    // ---------- outbound: webhook subscriptions (workspace-scoped) ----------
    async createSubscription({ url, events = ['*'], enabled = true, maxAttempts = 5, createdBy = null }) {
      const id = genId('whsub');
      const ts = nowIso();
      await driver.run(
        `INSERT INTO webhook_subscriptions (id, workspace_id, url, events_json, enabled, max_attempts, created_by, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        [id, ws, String(url), JSON.stringify(events), enabled ? 1 : 0, Math.floor(maxAttempts), createdBy, ts, ts]
      );
      return this.getSubscription(id);
    },
    async getSubscription(id) {
      return (await driver.get('SELECT * FROM webhook_subscriptions WHERE id = ? AND workspace_id = ?', [id, ws])) || null;
    },
    async listSubscriptions() {
      return driver.all('SELECT * FROM webhook_subscriptions WHERE workspace_id = ? ORDER BY created_at DESC', [ws]);
    },
    async updateSubscription(id, fields = {}) {
      const existing = await this.getSubscription(id);
      if (!existing) return null;
      const sets = [];
      const params = [];
      if ('url' in fields) { sets.push('url = ?'); params.push(String(fields.url)); }
      if ('events' in fields) { sets.push('events_json = ?'); params.push(JSON.stringify(fields.events)); }
      if ('enabled' in fields) { sets.push('enabled = ?'); params.push(fields.enabled ? 1 : 0); }
      if ('maxAttempts' in fields) { sets.push('max_attempts = ?'); params.push(Math.floor(fields.maxAttempts)); }
      sets.push('updated_at = ?'); params.push(nowIso());
      params.push(id, ws);
      await driver.run(`UPDATE webhook_subscriptions SET ${sets.join(', ')} WHERE id = ? AND workspace_id = ?`, params);
      return this.getSubscription(id);
    },
    async deleteSubscription(id) {
      const row = await this.getSubscription(id);
      if (!row) return null;
      await driver.run('DELETE FROM webhook_subscriptions WHERE id = ? AND workspace_id = ?', [id, ws]);
      return row;
    },

    // ---------- outbound: events (immutable, signed, built once per run+type) ----------
    async createOutboundEvent({ id, type, runId = null, tablePairId = null, verdict = null, revealMode, payloadJson, payloadHash, signature, signatureKeyId, signatureAlg, signedTs }) {
      await driver.run(
        `INSERT INTO outbound_events
           (id, workspace_id, type, run_id, table_pair_id, verdict, reveal_mode, payload_json, payload_hash, signature, signature_keyid, signature_alg, signed_ts, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id, ws, type, runId, tablePairId, verdict, revealMode, payloadJson, payloadHash, signature, signatureKeyId, signatureAlg, signedTs, nowIso()]
      );
      return this.getOutboundEvent(id);
    },
    async getOutboundEvent(id) {
      return (await driver.get('SELECT * FROM outbound_events WHERE id = ? AND workspace_id = ?', [id, ws])) || null;
    },

    // ---------- outbound: deliveries (idempotent, retried) ----------
    // INSERT-if-absent on the idempotency key, so re-emitting the same event for
    // the same subscription never creates a duplicate logical delivery.
    async createWebhookDelivery({ eventId, subscriptionId, idempotencyKey, maxAttempts }) {
      const existing = await driver.get('SELECT * FROM webhook_deliveries WHERE workspace_id = ? AND idempotency_key = ?', [ws, idempotencyKey]);
      if (existing) return existing;
      const id = genId('whdel');
      const ts = nowIso();
      await driver.run(
        `INSERT INTO webhook_deliveries
           (id, workspace_id, event_id, subscription_id, idempotency_key, status, attempts, max_attempts, next_attempt_at, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [id, ws, eventId, subscriptionId, idempotencyKey, 'pending', 0, Math.floor(maxAttempts), null, ts, ts]
      );
      return this.getDelivery(id);
    },
    async getDelivery(id) {
      return (await driver.get('SELECT * FROM webhook_deliveries WHERE id = ? AND workspace_id = ?', [id, ws])) || null;
    },
    async getDeliveryByIdempotencyKey(idempotencyKey) {
      return (await driver.get('SELECT * FROM webhook_deliveries WHERE workspace_id = ? AND idempotency_key = ?', [ws, idempotencyKey])) || null;
    },
    async listDeliveries({ subscriptionId = null, eventId = null, limit = 50, offset = 0 } = {}) {
      const where = ['workspace_id = ?'];
      const params = [ws];
      if (subscriptionId) { where.push('subscription_id = ?'); params.push(subscriptionId); }
      if (eventId) { where.push('event_id = ?'); params.push(eventId); }
      const lim = Math.max(1, Math.min(Number(limit) || 50, 200));
      const off = Math.max(0, Number(offset) || 0);
      params.push(lim, off);
      return driver.all(`SELECT * FROM webhook_deliveries WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, params);
    },
    async _getDeliveryAnyWorkspace(id) {
      return (await driver.get('SELECT * FROM webhook_deliveries WHERE id = ?', [id])) || null;
    },
    // Atomically claim the oldest DUE delivery across ALL workspaces (GLOBAL like
    // the run queue): status 'pending', or 'failed' with next_attempt_at <= now.
    // Moves it to 'delivering' and increments attempts inside the transaction
    // (guarded by the prior status), so two delivery workers cannot grab the same
    // row. Returns the claimed row (attempts already incremented) or null. The
    // HTTP POST happens OUTSIDE this transaction.
    async claimDueDelivery(now = nowIso()) {
      const claimedId = await driver.transaction(async (tx) => {
        const due = await tx.get(
          `SELECT id, status FROM webhook_deliveries
            WHERE status = 'pending' OR (status = 'failed' AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?)
            ORDER BY created_at ASC, id ASC LIMIT 1 ${tx.forUpdateSkipLocked}`,
          [now]
        );
        if (!due) return null;
        const res = await tx.run(
          "UPDATE webhook_deliveries SET status = 'delivering', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = ?",
          [nowIso(), due.id, due.status]
        );
        return res.changes === 1 ? due.id : null;
      });
      return claimedId ? this._getDeliveryAnyWorkspace(claimedId) : null;
    },
    async markDeliveryDelivered(id, statusCode = null) {
      await driver.run(
        "UPDATE webhook_deliveries SET status = 'delivered', delivered_at = ?, last_status_code = ?, last_error = NULL, updated_at = ? WHERE id = ? AND workspace_id = ?",
        [nowIso(), statusCode, nowIso(), id, ws]
      );
      return this.getDelivery(id);
    },
    async markDeliveryRetry(id, { statusCode = null, error = null, nextAttemptAt }) {
      await driver.run(
        "UPDATE webhook_deliveries SET status = 'failed', next_attempt_at = ?, last_status_code = ?, last_error = ?, updated_at = ? WHERE id = ? AND workspace_id = ?",
        [nextAttemptAt, statusCode, error ? String(error).slice(0, 1000) : null, nowIso(), id, ws]
      );
      return this.getDelivery(id);
    },
    async markDeliveryExhausted(id, { statusCode = null, error = null } = {}) {
      await driver.run(
        "UPDATE webhook_deliveries SET status = 'exhausted', next_attempt_at = NULL, last_status_code = ?, last_error = ?, updated_at = ? WHERE id = ? AND workspace_id = ?",
        [statusCode, error ? String(error).slice(0, 1000) : null, nowIso(), id, ws]
      );
      return this.getDelivery(id);
    },

    // ---------- connection profiles (encrypted-at-rest credentials) ----------
    async createConnectionProfile({ name, type, config = {} }) {
      const { publicConfig, secretConfig, secretKeys } = splitSecrets(config);
      const envelope = secretKeys.length ? encryptSecret(secretConfig) : null;
      const id = genId('cp');
      const ts = nowIso();
      await driver.run(
        `INSERT INTO connection_profiles
          (id, workspace_id, name, type, public_json, secret_keys_json, secret_envelope, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
        [id, ws, name, String(type), JSON.stringify(publicConfig), JSON.stringify(secretKeys), envelope, ts, ts]
      );
      return this.getConnectionProfile(id);
    },
    async getConnectionProfile(id) {
      return (await driver.get('SELECT * FROM connection_profiles WHERE id = ? AND workspace_id = ?', [id, ws])) || null;
    },
    async listConnectionProfiles() {
      return driver.all('SELECT * FROM connection_profiles WHERE workspace_id = ? ORDER BY created_at DESC', [ws]);
    },
    // SERVER-SIDE ONLY: full connection config (public + decrypted secrets), used
    // to open a warehouse connection in the worker. NEVER serialise this.
    async resolveConnectionConfig(id) {
      const row = await this.getConnectionProfile(id);
      if (!row) return null;
      const pub = parse(row.public_json, {});
      const secrets = row.secret_envelope ? decryptSecret(row.secret_envelope) : {};
      // Deep merge so secrets nested at ANY depth overlay their redaction
      // placeholders in the public projection (not just top-level fields).
      return { type: row.type, ...deepMergeSecrets(pub, secrets) };
    },

    // ---------- immutable audit log (append + read ONLY) ----------
    // Append a new entry to THIS workspace's hash chain. The seq, prev_hash, and
    // hash are computed inside a transaction against the current chain tail so
    // concurrent appends cannot fork the chain (SQLite serialises writers via
    // BEGIN IMMEDIATE; the UNIQUE(workspace_id, seq) constraint is the backstop
    // on Postgres). There is intentionally NO update or delete method.
    async appendAuditEntry({ actorType, actorId = null, actorSubject = null, action, targetType = null, targetId = null, metadata = null }) {
      const metadataJson = metadata != null ? JSON.stringify(metadata) : null;
      const createdAt = nowIso();
      const id = genId('audit');
      const inserted = await driver.transaction(async (tx) => {
        const tail = await tx.get(
          `SELECT seq, hash FROM audit_log WHERE workspace_id = ? ORDER BY seq DESC LIMIT 1 ${tx.forUpdateSkipLocked}`,
          [ws]
        );
        const seq = (tail?.seq ?? 0) + 1;
        const prevHash = tail?.hash ?? GENESIS_PREV;
        const hash = computeEntryHash({
          workspaceId: ws, seq, actorType, actorId, actorSubject,
          action, targetType, targetId, metadataJson, createdAt, prevHash,
        });
        await tx.run(
          `INSERT INTO audit_log
             (id, workspace_id, seq, actor_type, actor_id, actor_subject, action, target_type, target_id, metadata_json, prev_hash, hash, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [id, ws, seq, actorType, actorId, actorSubject, action, targetType, targetId, metadataJson, prevHash, hash, createdAt]
        );
        return { id, seq, hash };
      });
      return this.getAuditEntry(inserted.id);
    },
    async getAuditEntry(id) {
      return (await driver.get('SELECT * FROM audit_log WHERE id = ? AND workspace_id = ?', [id, ws])) || null;
    },
    // Query the workspace's audit trail with optional filters. `order` controls
    // direction ('asc' = chain order, 'desc' = newest first for display).
    async listAuditEntries({ action = null, actorSubject = null, targetType = null, targetId = null, since = null, until = null, limit = 100, offset = 0, order = 'asc' } = {}) {
      const where = ['workspace_id = ?'];
      const params = [ws];
      if (action) { where.push('action = ?'); params.push(action); }
      if (actorSubject) { where.push('actor_subject = ?'); params.push(actorSubject); }
      if (targetType) { where.push('target_type = ?'); params.push(targetType); }
      if (targetId) { where.push('target_id = ?'); params.push(targetId); }
      if (since) { where.push('created_at >= ?'); params.push(since); }
      if (until) { where.push('created_at <= ?'); params.push(until); }
      const dir = String(order).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
      const lim = Math.max(1, Math.min(Number(limit) || 100, 1000));
      const off = Math.max(0, Number(offset) || 0);
      params.push(lim, off);
      return driver.all(
        `SELECT * FROM audit_log WHERE ${where.join(' AND ')} ORDER BY seq ${dir} LIMIT ? OFFSET ?`,
        params
      );
    },
    // The full chain in ascending seq order (for export + verification).
    async allAuditEntries() {
      return driver.all('SELECT * FROM audit_log WHERE workspace_id = ? ORDER BY seq ASC', [ws]);
    },
    async countAuditEntries() {
      const row = await driver.get('SELECT CAST(COUNT(*) AS INTEGER) AS n FROM audit_log WHERE workspace_id = ?', [ws]);
      return row.n;
    },
    // Recompute + check the workspace's chain end-to-end (tamper detection).
    async verifyAuditChain() {
      return verifyChain(await this.allAuditEntries());
    },

    // ---------- API keys (scoped, revocable; credential for automation) ----------
    // getApiKeyByHash + touchApiKey are intentionally NOT workspace-scoped: auth
    // runs before workspace resolution and a key carries its own workspace_id.
    // The management methods (create/list/get/revoke) ARE scoped to this store's
    // workspace, so you can only manage keys in the workspace you reached.
    async getApiKeyByHash(keyHash) {
      return (await driver.get('SELECT * FROM api_keys WHERE key_hash = ?', [keyHash])) || null;
    },
    async touchApiKey(id) {
      await driver.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', [nowIso(), id]);
    },
    async createApiKey({ name, prefix, keyHash, scopes, createdBy = null }) {
      const id = genId('key');
      const ts = nowIso();
      await driver.run(
        `INSERT INTO api_keys (id, workspace_id, name, prefix, key_hash, scopes_json, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?)`,
        [id, ws, name, prefix, keyHash, JSON.stringify(scopes || []), createdBy, ts]
      );
      return this.getApiKey(id);
    },
    async getApiKey(id) {
      return (await driver.get('SELECT * FROM api_keys WHERE id = ? AND workspace_id = ?', [id, ws])) || null;
    },
    async listApiKeys() {
      return driver.all('SELECT * FROM api_keys WHERE workspace_id = ? ORDER BY created_at DESC', [ws]);
    },
    async revokeApiKey(id) {
      const row = await this.getApiKey(id);
      if (!row) return null;
      if (!row.revoked_at) {
        await driver.run('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND workspace_id = ?', [nowIso(), id, ws]);
      }
      return this.getApiKey(id);
    },

    // ---------- regulatory control mappings (migration ↔ framework controls) ----------
    // Idempotent per (workspace, table_pair, framework, control_id): re-mapping
    // the same control updates its name/note rather than duplicating it.
    async upsertControlMapping({ tablePairId, framework, controlId, controlName = null, note = null, createdBy = null }) {
      const ts = nowIso();
      const existing = await driver.get(
        'SELECT * FROM control_mappings WHERE workspace_id = ? AND table_pair_id = ? AND framework = ? AND control_id = ?',
        [ws, tablePairId, framework, controlId]
      );
      if (existing) {
        await driver.run(
          'UPDATE control_mappings SET control_name = ?, note = ?, updated_at = ? WHERE id = ?',
          [controlName, note, ts, existing.id]
        );
        return driver.get('SELECT * FROM control_mappings WHERE id = ?', [existing.id]);
      }
      const id = genId('ctl');
      await driver.run(
        `INSERT INTO control_mappings (id, workspace_id, table_pair_id, framework, control_id, control_name, note, created_by, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [id, ws, tablePairId, framework, controlId, controlName, note, createdBy, ts, ts]
      );
      return driver.get('SELECT * FROM control_mappings WHERE id = ?', [id]);
    },
    async getControlMapping(id) {
      return (await driver.get('SELECT * FROM control_mappings WHERE id = ? AND workspace_id = ?', [id, ws])) || null;
    },
    async listControlMappings(tablePairId = null) {
      if (tablePairId) {
        return driver.all(
          'SELECT * FROM control_mappings WHERE workspace_id = ? AND table_pair_id = ? ORDER BY framework ASC, control_id ASC',
          [ws, tablePairId]
        );
      }
      return driver.all('SELECT * FROM control_mappings WHERE workspace_id = ? ORDER BY framework ASC, control_id ASC', [ws]);
    },
    async deleteControlMapping(id) {
      const row = await this.getControlMapping(id);
      if (!row) return null;
      await driver.run('DELETE FROM control_mappings WHERE id = ? AND workspace_id = ?', [id, ws]);
      return row;
    },

    // ---------- compliance pack (per-migration, reproducible bundle) ----------
    // Assemble the self-contained compliance pack for a run: the migration
    // definition, the run's verdict + counts, the SIGNED evidence (reconstructed
    // from the persisted signature fields — no file read), the framework control
    // mappings, and the slice of the immutable audit trail relevant to this run /
    // migration. `packHash` is a deterministic fingerprint over the verification
    // SUBSTANCE only (migration + run + signed evidence + sorted controls); the
    // audit trail and generatedAt are carried as provenance but EXCLUDED from
    // packHash, so two exports of the same run + controls yield an identical hash.
    async assembleCompliancePack(runId) {
      const run = await this.getRun(runId);
      if (!run) return null;
      const tablePair = await this.getTablePair(run.table_pair_id);
      const controls = await this.listControlMappings(run.table_pair_id);
      const allEntries = await this.allAuditEntries();
      const relevant = allEntries.filter(
        (e) => e.target_id === run.id || e.target_id === run.table_pair_id
      );

      const migration = {
        tablePairId: run.table_pair_id,
        projectId: run.project_id,
        name: tablePair?.name ?? null,
        sourceType: tablePair?.source_type ?? null,
        targetType: tablePair?.target_type ?? null,
        keyColumns: tablePair ? parse(tablePair.key_columns_json, []) : [],
      };
      const runView = {
        id: run.id,
        verdict: run.verdict ?? null,
        sourceRowCount: run.source_row_count ?? null,
        targetRowCount: run.target_row_count ?? null,
        matchedRows: run.matched_rows ?? null,
        mismatchedRows: run.mismatched_rows ?? null,
        missingRows: run.missing_rows ?? null,
        extraRows: run.extra_rows ?? null,
        aggregateFailures: run.aggregate_failures ?? null,
        evidenceHash: run.evidence_hash ?? null,
        rulesHash: run.rules_hash ?? null,
        engineVersion: run.engine_version ?? null,
        completedAt: run.completed_at ?? null,
      };
      const signedEvidence = run.evidence_signature ? {
        alg: run.signature_alg ?? 'ed25519',
        keyId: run.signing_key_id ?? null,
        publicKey: run.signing_public_key ?? null,
        evidenceHash: run.evidence_hash ?? null,
        signature: run.evidence_signature,
      } : null;
      const controlMappings = controls
        .map((c) => ({ framework: c.framework, controlId: c.control_id, controlName: c.control_name ?? null, note: c.note ?? null }))
        .sort((a, b) => (a.framework + '\u0000' + a.controlId).localeCompare(b.framework + '\u0000' + b.controlId));

      // The reproducible content fingerprint (immutable facts + sorted controls).
      const content = {
        schema: COMPLIANCE_PACK_SCHEMA,
        workspaceId: ws,
        migration,
        run: runView,
        signedEvidence,
        controlMappings,
      };
      const packHash = computePackHash(content);

      return {
        ...content,
        evidenceReference: {
          evidenceHash: run.evidence_hash ?? null,
          reconciliationPath: displayLocator(run.evidence_json_path),
          downloadLink: run.evidence_json_path ? `/api/runs/${run.id}/evidence` : null,
        },
        auditTrail: relevant.map(publicAuditEntry),
        packHash,
        generatedAt: nowIso(),
      };
    },
  };

  return store;
}

// ---------------- public projections (API shapes) ----------------

export function publicOrganization(row) {
  if (!row) return null;
  return { id: row.id, name: row.name, createdAt: row.created_at, updatedAt: row.updated_at };
}

export function publicWorkspace(row) {
  if (!row) return null;
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    subject: row.subject,
    email: row.email ?? null,
    name: row.name ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Identity-provider projection. config_json holds only public verification
// material (issuer, audience, public key/cert) — never a credential — but we
// still surface a compact shape rather than echoing the raw JSON.
export function publicIdentityProvider(row) {
  if (!row) return null;
  const cfg = parse(row.config_json, {});
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    protocol: row.protocol,
    config: {
      issuer: cfg.issuer ?? null,
      audience: cfg.audience ?? null,
      alg: cfg.alg ?? null,
      // presence flags only; the key/cert material itself is not echoed back
      hasPublicKey: !!(cfg.publicKey || cfg.cert),
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function publicMembership(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    workspaceId: row.workspace_id,
    role: row.role,
    // present when the row was joined to workspaces (listMembershipsForUser)
    workspaceName: row.workspace_name ?? undefined,
    // present when the row came from listMembershipsForWorkspace (joined to users)
    user: row.user_subject !== undefined ? {
      id: row.user_id,
      subject: row.user_subject,
      email: row.user_email ?? null,
      name: row.user_name ?? null,
    } : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function publicProject(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    description: row.description ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    stats: {
      tablePairCount: row.table_pair_count ?? 0,
      runCount: row.run_count ?? 0,
      passCount: row.pass_count ?? 0,
      failCount: row.fail_count ?? 0,
      latestRunAt: row.latest_run_at ?? null,
    },
  };
}

export function publicTablePair(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    name: row.name,
    source: redactConfig(parse(row.source_config_json, { type: row.source_type })),
    target: redactConfig(parse(row.target_config_json, { type: row.target_type })),
    keyColumns: parse(row.key_columns_json, []),
    rules: parse(row.rules_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Display a stored locator: a local path becomes repo-relative; an s3:// URI is
// shown as-is (already a portable, non-filesystem reference).
function displayLocator(loc) {
  if (!loc) return loc ?? null;
  return loc.startsWith('s3://') ? loc : relativeToRoot(loc);
}

// Evidence/rules hashes + engine version are persisted on the run row, so the
// projection never reads the (possibly remote) manifest file.
export function publicRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    tablePairId: row.table_pair_id,
    status: row.status,
    engine: row.engine ?? null,
    verdict: row.verdict ?? null,
    startedAt: row.started_at ?? null,
    completedAt: row.completed_at ?? null,
    errorMessage: row.error_message ?? null,
    sourceRowCount: row.source_row_count ?? null,
    targetRowCount: row.target_row_count ?? null,
    matchedRows: row.matched_rows ?? null,
    mismatchedRows: row.mismatched_rows ?? null,
    missingRows: row.missing_rows ?? null,
    extraRows: row.extra_rows ?? null,
    aggregateFailures: row.aggregate_failures ?? null,
    evidenceHash: row.evidence_hash ?? null,
    rulesHash: row.rules_hash ?? null,
    engineVersion: row.engine_version ?? null,
    signature: row.evidence_signature ? {
      alg: row.signature_alg ?? 'ed25519',
      keyId: row.signing_key_id ?? null,
      publicKey: row.signing_public_key ?? null,
      signature: row.evidence_signature,
    } : null,
    artifacts: {
      evidenceJsonPath: displayLocator(row.evidence_json_path),
      reportHtmlPath: displayLocator(row.report_html_path),
      manifestPath: displayLocator(row.manifest_path),
      signatureJsonPath: displayLocator(row.signature_json_path),
    },
    links: {
      report: row.report_html_path ? `/api/runs/${row.id}/report` : null,
      evidence: row.evidence_json_path ? `/api/runs/${row.id}/evidence` : null,
      signature: row.signature_json_path ? `/api/runs/${row.id}/signature` : null,
      findings: `/api/runs/${row.id}/findings`,
    },
    createdAt: row.created_at,
  };
}

export function publicFinding(row) {
  if (!row) return null;
  return {
    id: row.id,
    runId: row.run_id,
    severity: row.severity,
    type: row.type,
    column: row.column_name ?? null,
    key: row.key_json ?? null,
    message: row.message ?? null,
    expectedValue: row.expected_value ?? null,
    actualValue: row.actual_value ?? null,
    diagnosis: row.diagnosis_json ? parse(row.diagnosis_json, null) : null,
    createdAt: row.created_at,
  };
}

// Public projection of a run schedule. enabled is normalised from the stored
// 0/1 to a boolean; cadence surfaces as either a cron string or intervalMs.
export function publicSchedule(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    tablePairId: row.table_pair_id,
    kind: row.kind,
    cron: row.cron_expr ?? null,
    intervalMs: row.interval_ms ?? null,
    engine: row.engine ?? null,
    enabled: !!row.enabled,
    nextRunAt: row.next_run_at ?? null,
    lastRunAt: row.last_run_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Public projection of a webhook subscription. The url is a destination, not a
// secret; events is parsed back to an array.
export function publicSubscription(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    url: row.url,
    events: parse(row.events_json, []),
    enabled: !!row.enabled,
    maxAttempts: row.max_attempts,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Public projection of a delivery log entry. NEVER includes the payload body (it
// may carry masked finding data and is large); it surfaces status + retry state
// + the signature metadata a recipient/operator needs.
export function publicDelivery(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    eventId: row.event_id,
    subscriptionId: row.subscription_id,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    nextAttemptAt: row.next_attempt_at ?? null,
    lastStatusCode: row.last_status_code ?? null,
    lastError: row.last_error ?? null,
    deliveredAt: row.delivered_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Public projection of an outbound event (metadata + signature; the payload is
// included since it is ALREADY the redacted body that left the platform).
export function publicOutboundEvent(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    type: row.type,
    runId: row.run_id ?? null,
    tablePairId: row.table_pair_id ?? null,
    verdict: row.verdict ?? null,
    revealMode: row.reveal_mode,
    payload: parse(row.payload_json, null),
    payloadHash: row.payload_hash,
    signature: { alg: row.signature_alg, keyId: row.signature_keyid, signature: row.signature, timestamp: row.signed_ts },
    createdAt: row.created_at,
  };
}

// Redacted view of a connection profile: public fields in the clear, every
// secret field shown as the redaction marker. NEVER decrypts the envelope.
export function publicConnectionProfile(row) {
  if (!row) return null;
  // The public projection already carries the redaction marker at every secret
  // path (top-level AND nested), since splitSecrets replaced each secret value
  // with it before storage. redactConfig is a belt-and-suspenders idempotent
  // pass; hasCredentials is taken from the recorded secret-key paths.
  const pub = parse(row.public_json, {});
  const secretKeys = parse(row.secret_keys_json, []);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    type: row.type,
    config: redactConfig(pub),
    hasCredentials: secretKeys.length > 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Public projection of an audit entry. The hash + prevHash + seq are included
// deliberately: they are what makes the trail independently verifiable by
// anyone who exports it (no secret is involved). metadata is parsed back to JSON.
export function publicAuditEntry(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    seq: row.seq,
    actor: {
      type: row.actor_type,
      id: row.actor_id ?? null,
      subject: row.actor_subject ?? null,
    },
    action: row.action,
    targetType: row.target_type ?? null,
    targetId: row.target_id ?? null,
    metadata: row.metadata_json ? parse(row.metadata_json, null) : null,
    prevHash: row.prev_hash,
    hash: row.hash,
    createdAt: row.created_at,
  };
}

// Public projection of an API key. NEVER includes the key hash; the raw key is
// only ever returned once, by the create route, and is not stored.
export function publicApiKey(row, rawKey = undefined) {
  if (!row) return null;
  const out = {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    prefix: row.prefix,
    scopes: parse(row.scopes_json, []),
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? null,
    revokedAt: row.revoked_at ?? null,
    active: !row.revoked_at,
  };
  if (rawKey !== undefined) out.key = rawKey; // shown exactly once at creation
  return out;
}

export function publicControlMapping(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    tablePairId: row.table_pair_id,
    framework: row.framework,
    controlId: row.control_id,
    controlName: row.control_name ?? null,
    note: row.note ?? null,
    createdBy: row.created_by ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

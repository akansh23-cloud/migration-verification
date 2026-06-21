// test/audit.test.js
// Phase 3, feature 6: the immutable, tamper-evident audit log, exercised over
// the REAL Express app with auth ON. The trail is APPEND-ONLY and written by the
// internal action handlers (run triggered, evidence exported, cutover decided,
// connection profile created, membership changed); it can only be QUERIED,
// VERIFIED, and EXPORTED. This proves:
//
//   (a) security-relevant actions append entries (run.triggered, evidence.exported, cutover.approved);
//   (b) GET /api/audit/verify recomputes the per-workspace hash chain -> ok:true;
//   (c) there is no mutation surface — DELETE/PUT/PATCH /api/audit/:id are 404;
//   (d) tampering with a stored row is DETECTED (verifyAuditChain -> ok:false, brokenAt);
//   (e) export returns NDJSON whose every line carries seq + prevHash + hash;
//   (f) RBAC — audit:read is owner/admin/auditor only (viewer/engineer 403);
//   (g) chains are per-workspace — one workspace's entries never appear in another.
//
// node:test isolates each test FILE in its own process, so the env vars set here
// do not leak into the auth-off files (api.test.js etc.). The auth harness below
// mirrors rbac.test.js (those helpers live inside that file and are not exported).

import { test } from 'node:test';
import assert from 'node:assert/strict';

// Auth signing secret + a fixed master key (connection profiles encrypt at rest).
process.env.MAP_AUTH_SECRET ||= Buffer.alloc(32, 9).toString('base64');
process.env.MAP_MASTER_KEY ||= Buffer.alloc(32, 13).toString('base64');

import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createServer } from '../src/server.js';
import { processNextRun } from '../src/worker.js';
import { _resetKeyCache } from '../src/crypto.js';
import { _resetEphemeralSecret } from '../src/auth/sessions.js';
import { _signOidcIdTokenHS256 } from '../src/auth/oidc.js';

_resetKeyCache();
_resetEphemeralSecret();

const OIDC_SECRET = 'audit-oidc-secret';
const OIDC_ISSUER = 'https://idp.audit.example.com';
const OIDC_AUD = 'map';

function idTokenFor(subject, email) {
  const now = Math.floor(Date.now() / 1000);
  return _signOidcIdTokenHS256(
    { iss: OIDC_ISSUER, aud: OIDC_AUD, sub: subject, email, name: subject, iat: now, exp: now + 3600 },
    OIDC_SECRET
  );
}

// Boot a fresh auth-ON server with its own in-memory DB. `call` returns the raw
// text too, so the NDJSON export can be inspected line by line.
async function freshAuthApp() {
  const base = createStore(await openDb(':memory:'));
  const app = createServer(base, { authEnabled: true });
  const srv = await new Promise((r) => { const x = app.listen(0, () => r(x)); });
  const root = `http://127.0.0.1:${srv.address().port}`;

  const call = async (p, { method = 'GET', token, ws, body } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (ws) headers['X-Workspace-Id'] = ws;
    const r = await fetch(root + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let parsed = null; try { parsed = JSON.parse(text); } catch { /* non-JSON (e.g. NDJSON) */ }
    return { status: r.status, body: parsed, text };
  };
  const signIn = async (organizationId, subject, email) => {
    const res = await call('/api/auth/oidc/callback', {
      method: 'POST', body: { organizationId, idToken: idTokenFor(subject, email) },
    });
    assert.equal(res.status, 201, `sign-in for ${subject} should succeed: ${res.text}`);
    return res.body.token;
  };
  return { base, srv, root, call, signIn };
}

// org + OIDC IdP + a workspace owned by owner-1 + a project & table pair so runs
// can be exercised. Returns ids + the owner's token.
async function provision(app) {
  const { call, signIn } = app;
  const org = (await call('/api/organizations', { method: 'POST', body: { name: 'Audit Org' } })).body;
  await call(`/api/organizations/${org.id}/identity-providers`, {
    method: 'POST',
    body: { name: 'Corp OIDC', protocol: 'oidc', config: { issuer: OIDC_ISSUER, audience: OIDC_AUD, alg: 'HS256', secret: OIDC_SECRET } },
  });
  const ownerToken = await signIn(org.id, 'owner-1', 'owner@example.com');
  const ws = (await call(`/api/organizations/${org.id}/workspaces`, {
    method: 'POST', token: ownerToken, body: { name: 'Audit WS' },
  })).body;
  assert.ok(ws.id, 'workspace created');

  const project = (await call('/api/projects', { method: 'POST', token: ownerToken, ws: ws.id, body: { name: 'Proj' } })).body;
  const tp = (await call(`/api/projects/${project.id}/table-pairs`, {
    method: 'POST', token: ownerToken, ws: ws.id,
    body: {
      name: 'pair',
      source: { type: 'csv', path: 'packages/verification-engine/examples/source.csv' },
      target: { type: 'csv', path: 'packages/verification-engine/examples/target_broken.csv' },
      keyColumns: ['id'],
      rules: { columnTypes: { id: 'NUMBER(10)', amount: 'NUMBER(12,2)' } },
    },
  })).body;

  return { org, ws, project, tp, ownerToken, base: app.base };
}

async function addMember(app, { org, ws, ownerToken }, subject, role) {
  const res = await app.call(`/api/workspaces/${ws.id}/members`, {
    method: 'POST', token: ownerToken, ws: ws.id, body: { subject, email: `${subject}@example.com`, role },
  });
  assert.equal(res.status, 201, `invite ${subject} as ${role}: ${res.text}`);
  const token = await app.signIn(org.id, subject, `${subject}@example.com`);
  return token;
}

// Trigger one run and execute it via the worker; returns the run id.
async function completedRun(app, ctx, token) {
  const enq = await app.call(`/api/table-pairs/${ctx.tp.id}/runs`, { method: 'POST', token, ws: ctx.ws.id, body: {} });
  assert.equal(enq.status, 202, `enqueue run: ${enq.text}`);
  await processNextRun(ctx.base);
  return enq.body.id;
}

// ---------------------------------------------------------------------------
// (a) actions append entries
// ---------------------------------------------------------------------------

test('audit: security-relevant actions append entries (run.triggered, evidence.exported, cutover.approved)', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call } = app;

    // A clean (PASS) table pair + run, so the cutover gate permits an approval
    // (a FAIL run — ctx.tp — can never be approved). Triggered FIRST so the
    // FAIL run below is the most recent run.triggered entry. Uses the tiny
    // committed fixtures (identical source/target -> PASS with no type rules).
    const cleanTp = (await call(`/api/projects/${ctx.project.id}/table-pairs`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: {
        name: 'clean-pair',
        source: { type: 'csv', path: 'apps/api/test/fixtures/recon_src.csv' },
        target: { type: 'csv', path: 'apps/api/test/fixtures/recon_match.csv' },
        keyColumns: ['id'],
        rules: {},
      },
    })).body;
    const cleanEnq = await call(`/api/table-pairs/${cleanTp.id}/runs`, { method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: {} });
    assert.equal(cleanEnq.status, 202, cleanEnq.text);
    await processNextRun(ctx.base);
    const passRunId = cleanEnq.body.id;
    assert.equal((await call(`/api/runs/${passRunId}`, { token: ctx.ownerToken, ws: ctx.ws.id })).body.verdict, 'PASS');

    const runId = await completedRun(app, ctx, ctx.ownerToken); // FAIL run (newest run.triggered)

    // download evidence -> evidence.exported
    assert.equal((await call(`/api/runs/${runId}/evidence`, { token: ctx.ownerToken, ws: ctx.ws.id })).status, 200);
    // cutover decision on the PASS run -> cutover.approved (gate permits it)
    const cut = await call(`/api/runs/${passRunId}/cutover`, { method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { decision: 'approved', note: 'looks good' } });
    assert.equal(cut.status, 201, cut.text);

    const audit = await call('/api/audit', { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(audit.status, 200);
    const actions = audit.body.entries.map((e) => e.action);
    for (const expected of ['run.triggered', 'evidence.exported', 'cutover.approved']) {
      assert.ok(actions.includes(expected), `expected a "${expected}" entry; saw ${JSON.stringify(actions)}`);
    }
    // newest-first ordering: the cutover we just did is the latest entry.
    assert.equal(audit.body.entries[0].action, 'cutover.approved');
    // every projected entry carries the fields that make it independently verifiable.
    for (const e of audit.body.entries) {
      assert.equal(typeof e.seq, 'number');
      assert.match(e.hash, /^sha256:[0-9a-f]{64}$/);
      assert.match(e.prevHash, /^sha256:[0-9a-f]{64}$/);
      assert.ok(e.actor && e.actor.type, 'entry has an actor');
    }
    // the most recent run.triggered entry records the actor + the FAIL run.
    const triggered = audit.body.entries.find((e) => e.action === 'run.triggered');
    assert.equal(triggered.actor.subject, 'owner-1');
    assert.equal(triggered.targetId, runId);
  } finally { app.srv.close(); }
});

// connection_profile.created is wired in its own route — prove it appends too.
test('audit: creating a connection profile appends connection_profile.created', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call } = app;
    const created = await call('/api/connection-profiles', {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { name: 'Warehouse', type: 'databricks', config: { host: 'x', token: 'secret-should-not-leak' } },
    });
    assert.equal(created.status, 201, created.text);

    const audit = await call('/api/audit?action=connection_profile.created', { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(audit.status, 200);
    assert.equal(audit.body.entries.length, 1);
    const e = audit.body.entries[0];
    assert.equal(e.targetType, 'connection_profile');
    assert.equal(e.metadata.type, 'databricks');
    assert.equal(e.metadata.name, 'Warehouse');
    // the secret value is never written to the trail.
    assert.ok(!JSON.stringify(e).includes('secret-should-not-leak'), 'no secret in the audit entry');
  } finally { app.srv.close(); }
});

// member.added / member.removed are wired on the BASE store (before resolveWorkspace).
test('audit: membership changes append member.added and member.removed', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call } = app;
    await addMember(app, ctx, 'eng-x', 'engineer');
    const del = await call(`/api/workspaces/${ctx.ws.id}/members/eng-x`, { method: 'DELETE', token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(del.status, 200, del.text);

    const added = (await call('/api/audit?action=member.added', { token: ctx.ownerToken, ws: ctx.ws.id })).body.entries;
    const removed = (await call('/api/audit?action=member.removed', { token: ctx.ownerToken, ws: ctx.ws.id })).body.entries;
    assert.equal(added.length, 1);
    assert.equal(added[0].metadata.targetSubject, 'eng-x');
    assert.equal(added[0].metadata.role, 'engineer');
    assert.equal(removed.length, 1);
    assert.equal(removed[0].metadata.targetSubject, 'eng-x');
  } finally { app.srv.close(); }
});

// ---------------------------------------------------------------------------
// (b) chain verification
// ---------------------------------------------------------------------------

test('audit: GET /api/audit/verify recomputes the chain and returns ok:true', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call } = app;
    const runId = await completedRun(app, ctx, ctx.ownerToken);
    await call(`/api/runs/${runId}/evidence`, { token: ctx.ownerToken, ws: ctx.ws.id });

    const verify = await call('/api/audit/verify', { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(verify.status, 200);
    assert.equal(verify.body.ok, true);
    assert.equal(verify.body.brokenAt, null);
    assert.ok(verify.body.length >= 2, 'chain has the entries we appended');
    assert.match(verify.body.head, /^sha256:[0-9a-f]{64}$/);
  } finally { app.srv.close(); }
});

// ---------------------------------------------------------------------------
// (c) no mutation surface
// ---------------------------------------------------------------------------

test('audit: there is no mutation route — DELETE/PUT/PATCH /api/audit/:id are 404', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call } = app;
    const runId = await completedRun(app, ctx, ctx.ownerToken);
    const entry = (await call('/api/audit', { token: ctx.ownerToken, ws: ctx.ws.id })).body.entries[0];
    assert.ok(entry?.id, 'have an entry id to target');

    // Authenticated owner with a valid workspace: a 404 here means the ROUTE
    // does not exist (not an auth failure) — the trail is append-only.
    for (const method of ['DELETE', 'PUT', 'PATCH']) {
      const res = await call(`/api/audit/${entry.id}`, { method, token: ctx.ownerToken, ws: ctx.ws.id, body: { action: 'hacked' } });
      assert.equal(res.status, 404, `${method} /api/audit/:id should be 404, was ${res.status}`);
    }
  } finally { app.srv.close(); }
});

// ---------------------------------------------------------------------------
// (d) tamper detection
// ---------------------------------------------------------------------------

test('audit: tampering with a stored entry is detected (verifyAuditChain ok:false with brokenAt)', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call, base } = app;
    const runId = await completedRun(app, ctx, ctx.ownerToken);
    await call(`/api/runs/${runId}/evidence`, { token: ctx.ownerToken, ws: ctx.ws.id });

    // clean chain first
    assert.equal((await base.forWorkspace(ctx.ws.id).verifyAuditChain()).ok, true);

    // Directly mutate seq 1's action in the database (simulating an attacker with
    // write access). The recomputed hash for seq 1 no longer matches its stored
    // hash, so verification fails AT that seq.
    await base.driver.run(
      'UPDATE audit_log SET action = ? WHERE workspace_id = ? AND seq = ?',
      ['tampered.action', ctx.ws.id, 1]
    );
    const result = await base.forWorkspace(ctx.ws.id).verifyAuditChain();
    assert.equal(result.ok, false);
    assert.equal(result.brokenAt, 1);
    assert.match(result.reason, /tampered|hash mismatch/i);

    // and the HTTP verify endpoint reports the breakage with 409.
    const verify = await call('/api/audit/verify', { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(verify.status, 409);
    assert.equal(verify.body.ok, false);
  } finally { app.srv.close(); }
});

// ---------------------------------------------------------------------------
// (e) export with hashes
// ---------------------------------------------------------------------------

test('audit: export returns NDJSON whose every line carries seq + prevHash + hash', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call } = app;
    const runId = await completedRun(app, ctx, ctx.ownerToken);
    await call(`/api/runs/${runId}/evidence`, { token: ctx.ownerToken, ws: ctx.ws.id });

    const exp = await call('/api/audit/export', { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(exp.status, 200);
    const lines = exp.text.trim().split('\n').filter(Boolean);
    assert.ok(lines.length >= 2, 'at least the run.triggered + evidence.exported lines');
    let prevSeq = 0;
    for (const line of lines) {
      const e = JSON.parse(line);
      assert.equal(typeof e.seq, 'number');
      assert.match(e.hash, /^sha256:[0-9a-f]{64}$/);
      assert.match(e.prevHash, /^sha256:[0-9a-f]{64}$/);
      assert.ok(e.seq > prevSeq, 'NDJSON export is in ascending seq order');
      prevSeq = e.seq;
    }

    // ?format=json yields a JSON array of the same entries.
    const json = await call('/api/audit/export?format=json', { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(json.status, 200);
    assert.equal(json.body.workspaceId, ctx.ws.id);
    assert.equal(json.body.entries.length, lines.length);
  } finally { app.srv.close(); }
});

// ---------------------------------------------------------------------------
// (f) RBAC on the audit surface
// ---------------------------------------------------------------------------

test('audit RBAC: audit:read is owner/admin/auditor only (viewer + engineer 403)', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call } = app;
    await completedRun(app, ctx, ctx.ownerToken);

    const adminTok = await addMember(app, ctx, 'admin-1', 'admin');
    const engineerTok = await addMember(app, ctx, 'eng-1', 'engineer');
    const auditorTok = await addMember(app, ctx, 'aud-1', 'auditor');
    const viewerTok = await addMember(app, ctx, 'view-1', 'viewer');

    const read = (tok) => call('/api/audit', { token: tok, ws: ctx.ws.id }).then((r) => r.status);
    const exportTrail = (tok) => call('/api/audit/export', { token: tok, ws: ctx.ws.id }).then((r) => r.status);

    // can read
    assert.equal(await read(ctx.ownerToken), 200);
    assert.equal(await read(adminTok), 200);
    assert.equal(await read(auditorTok), 200);
    // cannot read
    assert.equal(await read(engineerTok), 403);
    assert.equal(await read(viewerTok), 403);

    // export requires audit:export (owner/admin/auditor have it; others 403)
    assert.equal(await exportTrail(auditorTok), 200);
    assert.equal(await exportTrail(engineerTok), 403);
    assert.equal(await exportTrail(viewerTok), 403);
  } finally { app.srv.close(); }
});

// ---------------------------------------------------------------------------
// (g) per-workspace isolation
// ---------------------------------------------------------------------------

test('audit: chains are per-workspace — one workspace never sees another\'s entries', async () => {
  const app = await freshAuthApp();
  try {
    const { call, signIn } = app;
    const org = (await call('/api/organizations', { method: 'POST', body: { name: 'Two-WS Org' } })).body;
    await call(`/api/organizations/${org.id}/identity-providers`, {
      method: 'POST',
      body: { name: 'OIDC', protocol: 'oidc', config: { issuer: OIDC_ISSUER, audience: OIDC_AUD, alg: 'HS256', secret: OIDC_SECRET } },
    });
    const ownerTok = await signIn(org.id, 'owner-2', 'owner2@example.com');

    // Two workspaces owned by the same principal.
    const wsA = (await call(`/api/organizations/${org.id}/workspaces`, { method: 'POST', token: ownerTok, body: { name: 'A' } })).body;
    const wsB = (await call(`/api/organizations/${org.id}/workspaces`, { method: 'POST', token: ownerTok, body: { name: 'B' } })).body;

    // Drive a run in A only.
    const projA = (await call('/api/projects', { method: 'POST', token: ownerTok, ws: wsA.id, body: { name: 'A-proj' } })).body;
    const tpA = (await call(`/api/projects/${projA.id}/table-pairs`, {
      method: 'POST', token: ownerTok, ws: wsA.id,
      body: {
        name: 'pair',
        source: { type: 'csv', path: 'packages/verification-engine/examples/source.csv' },
        target: { type: 'csv', path: 'packages/verification-engine/examples/target_broken.csv' },
        keyColumns: ['id'],
        rules: { columnTypes: { id: 'NUMBER(10)', amount: 'NUMBER(12,2)' } },
      },
    })).body;
    const enq = await call(`/api/table-pairs/${tpA.id}/runs`, { method: 'POST', token: ownerTok, ws: wsA.id, body: {} });
    assert.equal(enq.status, 202);
    await processNextRun(app.base);

    // A has its run.triggered entry; B's chain is empty.
    const auditA = await call('/api/audit', { token: ownerTok, ws: wsA.id });
    const auditB = await call('/api/audit', { token: ownerTok, ws: wsB.id });
    assert.ok(auditA.body.count >= 1);
    assert.ok(auditA.body.entries.some((e) => e.action === 'run.triggered' && e.targetId === enq.body.id));
    assert.equal(auditB.body.count, 0);
    assert.equal(auditB.body.entries.length, 0);
    // A's chain starts at seq 1 (independent per workspace).
    assert.equal(Math.min(...auditA.body.entries.map((e) => e.seq)), 1);
  } finally { app.srv.close(); }
});

// test/rbac.test.js
// 5b. Authentication + RBAC over the REAL Express app with auth turned ON
// (createServer(base, { authEnabled: true })). This proves the end-to-end story
// the brief asks for:
//
//   * SSO sign-in via OIDC mints a bearer token (the SAML path is unit-tested
//     in auth.test.js; here OIDC stands in for "a verified principal").
//   * With auth ON the X-Workspace-Id header is no longer trusted on its own:
//     a principal can only reach a workspace it is a MEMBER of, and a
//     non-member is told 404 (no existence leak) — the authz boundary.
//   * Each of the five roles — owner, admin, engineer, auditor, viewer — is
//     held to its exact permission surface at the API layer.
//   * The auditor seat specifically can READ + VERIFY evidence but cannot run.
//   * The verification engine, counts, hashes, and evidence are untouched: an
//     auditor's verify endpoint recomputes the SAME hash the engine recorded.
//
// The whole suite runs over both drivers would be ideal, but isolation across
// drivers is already proven in tenancy.test.js; RBAC is driver-agnostic (it
// reads memberships through the same store contract), so this runs on SQLite.

import { test } from 'node:test';
import assert from 'node:assert/strict';

// Auth signing secret + a fixed master key (connection profiles encrypt).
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

const OIDC_SECRET = 'rbac-oidc-secret';
const OIDC_ISSUER = 'https://idp.rbac.example.com';
const OIDC_AUD = 'map';

function idTokenFor(subject, email) {
  const now = Math.floor(Date.now() / 1000);
  return _signOidcIdTokenHS256(
    { iss: OIDC_ISSUER, aud: OIDC_AUD, sub: subject, email, name: subject, iat: now, exp: now + 3600 },
    OIDC_SECRET
  );
}

// Boot a fresh auth-ON server with its own in-memory DB.
async function freshAuthApp() {
  const base = createStore(await openDb(':memory:'));
  const app = createServer(base, { authEnabled: true });
  const srv = await new Promise((r) => { const x = app.listen(0, () => r(x)); });
  const root = `http://127.0.0.1:${srv.address().port}`;

  // A fetch helper that optionally carries a bearer token + workspace header.
  const call = async (p, { method = 'GET', token, ws, body } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (ws) headers['X-Workspace-Id'] = ws;
    const r = await fetch(root + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let parsed = null; try { parsed = await r.json(); } catch { /* no body */ }
    return { status: r.status, body: parsed };
  };
  // Sign in via OIDC -> bearer token.
  const signIn = async (organizationId, subject, email) => {
    const res = await call('/api/auth/oidc/callback', {
      method: 'POST', body: { organizationId, idToken: idTokenFor(subject, email) },
    });
    assert.equal(res.status, 201, `sign-in for ${subject} should succeed: ${JSON.stringify(res.body)}`);
    return res.body.token;
  };
  return { base, srv, root, call, signIn };
}

// Provision: org + OIDC IdP + a workspace owned by `ownerSubject`, plus a table
// pair so runs can be exercised. Returns ids + the owner's token.
async function provision(app) {
  const { call, signIn } = app;
  // org (open bootstrap) ...
  const org = (await call('/api/organizations', { method: 'POST', body: { name: 'RBAC Org' } })).body;
  // ... wire its OIDC IdP (open bootstrap seam) ...
  await call(`/api/organizations/${org.id}/identity-providers`, {
    method: 'POST',
    body: { name: 'Corp OIDC', protocol: 'oidc', config: { issuer: OIDC_ISSUER, audience: OIDC_AUD, alg: 'HS256', secret: OIDC_SECRET } },
  });
  // ... owner signs in, then creates the workspace (becomes its owner) ...
  const ownerToken = await signIn(org.id, 'owner-1', 'owner@example.com');
  const ws = (await call(`/api/organizations/${org.id}/workspaces`, {
    method: 'POST', token: ownerToken, body: { name: 'Cutover WS' },
  })).body;
  assert.ok(ws.id, 'workspace created');

  // a project + table pair (owner can do everything)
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

// Invite a user with a given role (as the owner) and sign them in.
async function addMember(app, { org, ws, ownerToken }, subject, role) {
  const res = await app.call(`/api/workspaces/${ws.id}/members`, {
    method: 'POST', token: ownerToken, ws: ws.id, body: { subject, email: `${subject}@example.com`, role },
  });
  assert.equal(res.status, 201, `invite ${subject} as ${role}: ${JSON.stringify(res.body)}`);
  const token = await app.signIn(org.id, subject, `${subject}@example.com`);
  return token;
}

// ---------------------------------------------------------------------------
// Authentication gate
// ---------------------------------------------------------------------------

test('auth ON: data routes require a bearer token (401 without one)', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    // no token at all
    assert.equal((await app.call('/api/projects', { ws: ctx.ws.id })).status, 401);
    // a garbage token
    assert.equal((await app.call('/api/projects', { token: 'bogus.token.here', ws: ctx.ws.id })).status, 401);
  } finally { app.srv.close(); }
});

test('auth ON: a workspace header is required, and an unknown workspace is 404', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    // valid token but no workspace header
    assert.equal((await app.call('/api/projects', { token: ctx.ownerToken })).status, 400);
    // valid token but a workspace that doesn't exist
    assert.equal((await app.call('/api/projects', { token: ctx.ownerToken, ws: 'ws_nope' })).status, 404);
  } finally { app.srv.close(); }
});

test('OIDC sign-in is rejected when the token does not verify against the configured IdP', async () => {
  const app = await freshAuthApp();
  try {
    const org = (await app.call('/api/organizations', { method: 'POST', body: { name: 'O' } })).body;
    await app.call(`/api/organizations/${org.id}/identity-providers`, {
      method: 'POST',
      body: { name: 'OIDC', protocol: 'oidc', config: { issuer: OIDC_ISSUER, audience: OIDC_AUD, alg: 'HS256', secret: OIDC_SECRET } },
    });
    // token signed with the WRONG secret -> 401
    const badToken = _signOidcIdTokenHS256(
      { iss: OIDC_ISSUER, aud: OIDC_AUD, sub: 'x', exp: Math.floor(Date.now() / 1000) + 60 },
      'not-the-configured-secret'
    );
    const res = await app.call('/api/auth/oidc/callback', { method: 'POST', body: { organizationId: org.id, idToken: badToken } });
    assert.equal(res.status, 401);
  } finally { app.srv.close(); }
});

// ---------------------------------------------------------------------------
// Cross-workspace authorization boundary
// ---------------------------------------------------------------------------

test('authz boundary: a member of one workspace cannot reach another (404, no leak)', async () => {
  const app = await freshAuthApp();
  try {
    const { call, signIn } = app;
    const org = (await call('/api/organizations', { method: 'POST', body: { name: 'Two-WS Org' } })).body;
    await call(`/api/organizations/${org.id}/identity-providers`, {
      method: 'POST',
      body: { name: 'OIDC', protocol: 'oidc', config: { issuer: OIDC_ISSUER, audience: OIDC_AUD, alg: 'HS256', secret: OIDC_SECRET } },
    });

    // Alice owns WS-A; Bob owns WS-B.
    const aliceTok = await signIn(org.id, 'alice', 'alice@example.com');
    const wsA = (await call(`/api/organizations/${org.id}/workspaces`, { method: 'POST', token: aliceTok, body: { name: 'A' } })).body;
    const projA = (await call('/api/projects', { method: 'POST', token: aliceTok, ws: wsA.id, body: { name: 'A-proj' } })).body;

    const bobTok = await signIn(org.id, 'bob', 'bob@example.com');
    const wsB = (await call(`/api/organizations/${org.id}/workspaces`, { method: 'POST', token: bobTok, body: { name: 'B' } })).body;

    // Bob is NOT a member of WS-A: presenting WS-A's id is a 404 (not 403), and
    // Alice's project is invisible to him.
    assert.equal((await call('/api/projects', { token: bobTok, ws: wsA.id })).status, 404);
    assert.equal((await call(`/api/projects/${projA.id}`, { token: bobTok, ws: wsA.id })).status, 404);

    // Alice still sees her own.
    const aList = await call('/api/projects', { token: aliceTok, ws: wsA.id });
    assert.equal(aList.status, 200);
    assert.ok(aList.body.some((p) => p.id === projA.id));

    // Bob's own workspace works (sanity: it's authz, not a broken token).
    assert.equal((await call('/api/projects', { token: bobTok, ws: wsB.id })).status, 200);
  } finally { app.srv.close(); }
});

test('/auth/me reports the principal and their memberships', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const me = await app.call('/api/auth/me', { token: ctx.ownerToken });
    assert.equal(me.status, 200);
    assert.equal(me.body.authenticated, true);
    assert.equal(me.body.user.subject, 'owner-1');
    assert.ok(me.body.memberships.some((m) => m.workspaceId === ctx.ws.id && m.role === 'owner'));
    // Memberships carry the workspace name so the web switcher can label them.
    const own = me.body.memberships.find((m) => m.workspaceId === ctx.ws.id);
    assert.ok(own.workspaceName, 'membership includes workspaceName');
  } finally { app.srv.close(); }
});

test('logout revokes the session: the token stops working', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    // token works ...
    assert.equal((await app.call('/api/projects', { token: ctx.ownerToken, ws: ctx.ws.id })).status, 200);
    // ... logout ...
    assert.equal((await app.call('/api/auth/logout', { method: 'POST', token: ctx.ownerToken })).status, 200);
    // ... now rejected (revoked).
    assert.equal((await app.call('/api/projects', { token: ctx.ownerToken, ws: ctx.ws.id })).status, 401);
  } finally { app.srv.close(); }
});

// ---------------------------------------------------------------------------
// Per-role permission boundaries
// ---------------------------------------------------------------------------

// A compact matrix of what each role may do, asserted against the live API.
// For each role we sign in a distinct user, then probe representative actions.
test('RBAC: each role is held to its exact permission surface', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call } = app;
    const { ws, project, tp } = ctx;

    // Produce one completed run (as owner) so read/verify endpoints have data.
    const enq = await call(`/api/table-pairs/${tp.id}/runs`, { method: 'POST', token: ctx.ownerToken, ws: ws.id, body: {} });
    assert.equal(enq.status, 202);
    await processNextRun(ctx.base);
    const runId = enq.body.id;
    // Confirm the run completed with the engine's verdict + a hash.
    const ownerRun = (await call(`/api/runs/${runId}`, { token: ctx.ownerToken, ws: ws.id })).body;
    assert.equal(ownerRun.verdict, 'FAIL');
    assert.match(ownerRun.evidenceHash, /^sha256:[0-9a-f]{64}$/);

    // Sign in one user per role.
    const adminTok = await addMember(app, ctx, 'admin-1', 'admin');
    const engineerTok = await addMember(app, ctx, 'eng-1', 'engineer');
    const auditorTok = await addMember(app, ctx, 'aud-1', 'auditor');
    const viewerTok = await addMember(app, ctx, 'view-1', 'viewer');

    // Helpers to probe each capability and return the status code.
    const tryReadProjects = (tok) => call('/api/projects', { token: tok, ws: ws.id }).then((r) => r.status);
    const tryCreateProject = (tok) => call('/api/projects', { method: 'POST', token: tok, ws: ws.id, body: { name: 'x' } }).then((r) => r.status);
    const tryCreateRun = (tok) => call(`/api/table-pairs/${tp.id}/runs`, { method: 'POST', token: tok, ws: ws.id, body: {} }).then((r) => r.status);
    const tryReadRun = (tok) => call(`/api/runs/${runId}`, { token: tok, ws: ws.id }).then((r) => r.status);
    const tryReadEvidence = (tok) => call(`/api/runs/${runId}/evidence`, { token: tok, ws: ws.id }).then((r) => r.status);
    const tryVerify = (tok) => call(`/api/runs/${runId}/verify`, { token: tok, ws: ws.id }).then((r) => r.status);
    const tryReadMembers = (tok) => call(`/api/workspaces/${ws.id}/members`, { token: tok, ws: ws.id }).then((r) => r.status);
    const tryManageMember = (tok) => call(`/api/workspaces/${ws.id}/members`, {
      method: 'POST', token: tok, ws: ws.id, body: { subject: 'probe-' + Math.random().toString(36).slice(2), role: 'viewer' },
    }).then((r) => r.status);

    const OK = 200, CREATED = 201, ENQ = 202, FORBIDDEN = 403;

    // ---- owner: everything ----
    assert.equal(await tryReadProjects(ctx.ownerToken), OK);
    assert.equal(await tryCreateProject(ctx.ownerToken), CREATED);
    assert.equal(await tryCreateRun(ctx.ownerToken), ENQ);
    assert.equal(await tryReadEvidence(ctx.ownerToken), OK);
    assert.equal(await tryVerify(ctx.ownerToken), OK);
    assert.equal(await tryReadMembers(ctx.ownerToken), OK);
    assert.equal(await tryManageMember(ctx.ownerToken), CREATED);

    // ---- admin: data + members, but (in this MVP) the same data surface as owner ----
    assert.equal(await tryReadProjects(adminTok), OK);
    assert.equal(await tryCreateProject(adminTok), CREATED);
    assert.equal(await tryCreateRun(adminTok), ENQ);
    assert.equal(await tryReadEvidence(adminTok), OK);
    assert.equal(await tryVerify(adminTok), OK);
    assert.equal(await tryReadMembers(adminTok), OK);
    assert.equal(await tryManageMember(adminTok), CREATED);

    // ---- engineer: do the work, but NOT manage members ----
    assert.equal(await tryReadProjects(engineerTok), OK);
    assert.equal(await tryCreateProject(engineerTok), CREATED);
    assert.equal(await tryCreateRun(engineerTok), ENQ);
    assert.equal(await tryReadEvidence(engineerTok), OK);
    assert.equal(await tryVerify(engineerTok), FORBIDDEN); // engineer does not get evidence:verify
    assert.equal(await tryReadMembers(engineerTok), FORBIDDEN);
    assert.equal(await tryManageMember(engineerTok), FORBIDDEN);

    // ---- auditor: READ-ONLY + evidence verification; cannot create or run ----
    assert.equal(await tryReadProjects(auditorTok), OK);
    assert.equal(await tryReadRun(auditorTok), OK);
    assert.equal(await tryReadEvidence(auditorTok), OK);
    assert.equal(await tryVerify(auditorTok), OK);       // the compliance capability
    assert.equal(await tryCreateProject(auditorTok), FORBIDDEN);
    assert.equal(await tryCreateRun(auditorTok), FORBIDDEN);
    assert.equal(await tryManageMember(auditorTok), FORBIDDEN);

    // ---- viewer: read metadata only; no raw evidence, no verify, no writes ----
    assert.equal(await tryReadProjects(viewerTok), OK);
    assert.equal(await tryReadRun(viewerTok), OK);
    assert.equal(await tryReadEvidence(viewerTok), FORBIDDEN); // no evidence:read
    assert.equal(await tryVerify(viewerTok), FORBIDDEN);
    assert.equal(await tryCreateProject(viewerTok), FORBIDDEN);
    assert.equal(await tryCreateRun(viewerTok), FORBIDDEN);
    assert.equal(await tryReadMembers(viewerTok), FORBIDDEN);
  } finally { app.srv.close(); }
});

test('auditor verify endpoint confirms the engine-recorded evidence hash (no recompute drift)', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call } = app;
    const enq = await call(`/api/table-pairs/${ctx.tp.id}/runs`, { method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: {} });
    await processNextRun(ctx.base);
    const runId = enq.body.id;

    const auditorTok = await addMember(app, ctx, 'auditor-verify', 'auditor');
    const verify = await call(`/api/runs/${runId}/verify`, { token: auditorTok, ws: ctx.ws.id });
    assert.equal(verify.status, 200);
    assert.equal(verify.body.verified, true);
    // The independently recomputed hash equals what the run recorded — the
    // determinism guarantee, surfaced to an auditor.
    assert.equal(verify.body.recomputedEvidenceHash, verify.body.recordedEvidenceHash);
    assert.match(verify.body.recomputedEvidenceHash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(verify.body.verdict, 'FAIL');
  } finally { app.srv.close(); }
});

// ---------------------------------------------------------------------------
// Member-management guardrails
// ---------------------------------------------------------------------------

test('member management: an admin cannot grant owner or admin (privilege ceiling)', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const adminTok = await addMember(app, ctx, 'admin-ceiling', 'admin');
    // admin may add an engineer ...
    const okRes = await app.call(`/api/workspaces/${ctx.ws.id}/members`, {
      method: 'POST', token: adminTok, ws: ctx.ws.id, body: { subject: 'eng-by-admin', role: 'engineer' },
    });
    assert.equal(okRes.status, 201);
    // ... but NOT another admin or an owner.
    const adminGrant = await app.call(`/api/workspaces/${ctx.ws.id}/members`, {
      method: 'POST', token: adminTok, ws: ctx.ws.id, body: { subject: 'admin-by-admin', role: 'admin' },
    });
    assert.equal(adminGrant.status, 403);
    const ownerGrant = await app.call(`/api/workspaces/${ctx.ws.id}/members`, {
      method: 'POST', token: adminTok, ws: ctx.ws.id, body: { subject: 'owner-by-admin', role: 'owner' },
    });
    assert.equal(ownerGrant.status, 403);
  } finally { app.srv.close(); }
});

test('member management: the last owner cannot be removed', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    // owner-1 is the only owner; removing them must 409.
    const res = await app.call(`/api/workspaces/${ctx.ws.id}/members/owner-1`, {
      method: 'DELETE', token: ctx.ownerToken, ws: ctx.ws.id,
    });
    assert.equal(res.status, 409);
  } finally { app.srv.close(); }
});

test('role changes take effect: promoting a viewer to engineer unlocks run creation', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call } = app;
    const viewerTok = await addMember(app, ctx, 'promote-me', 'viewer');
    // viewer cannot create a run ...
    assert.equal((await call(`/api/table-pairs/${ctx.tp.id}/runs`, { method: 'POST', token: viewerTok, ws: ctx.ws.id, body: {} })).status, 403);
    // ... owner promotes them to engineer (upsert membership) ...
    const up = await call(`/api/workspaces/${ctx.ws.id}/members`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { subject: 'promote-me', role: 'engineer' },
    });
    assert.equal(up.status, 201);
    // ... and the SAME token now succeeds (role is read per-request from the store).
    assert.equal((await call(`/api/table-pairs/${ctx.tp.id}/runs`, { method: 'POST', token: viewerTok, ws: ctx.ws.id, body: {} })).status, 202);
  } finally { app.srv.close(); }
});

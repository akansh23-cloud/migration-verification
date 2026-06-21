// test/_harness4.js
// Shared auth-ON harness for the Phase-4 suites (API keys, control mapping +
// compliance pack, SCIM). It mirrors the rbac.test.js harness but is factored
// out so each suite imports it rather than copying it. The auth/master secrets
// are set at the TOP of this module — before any app module is imported — so
// config.js reads them; each test file's first import must be this harness.

process.env.MAP_AUTH_SECRET ||= Buffer.alloc(32, 9).toString('base64');
process.env.MAP_MASTER_KEY ||= Buffer.alloc(32, 13).toString('base64');

import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createServer } from '../src/server.js';
import { processNextRun } from '../src/worker.js';
import { _resetKeyCache } from '../src/crypto.js';
import { _resetEphemeralSecret } from '../src/auth/sessions.js';
import { _signOidcIdTokenHS256 } from '../src/auth/oidc.js';

_resetKeyCache();
_resetEphemeralSecret();

export const OIDC_SECRET = 'phase4-oidc-secret';
export const OIDC_ISSUER = 'https://idp.phase4.example.com';
export const OIDC_AUD = 'map';

export function idTokenFor(subject, email) {
  const now = Math.floor(Date.now() / 1000);
  return _signOidcIdTokenHS256(
    { iss: OIDC_ISSUER, aud: OIDC_AUD, sub: subject, email, name: subject, iat: now, exp: now + 3600 },
    OIDC_SECRET
  );
}

// Boot a fresh auth-ON server with its own in-memory DB. `call` returns status,
// parsed JSON body (when the response is JSON), raw text, and headers — so SCIM
// (application/scim+json), the compliance pack (an attachment), and 204s are all
// handled.
export async function freshAuthApp() {
  const base = createStore(await openDb(':memory:'));
  const app = createServer(base, { authEnabled: true });
  const srv = await new Promise((r) => { const x = app.listen(0, () => r(x)); });
  const root = `http://127.0.0.1:${srv.address().port}`;

  const call = async (p, { method = 'GET', token, ws, body, raw } = {}) => {
    const headers = {};
    if (!raw) headers['Content-Type'] = 'application/json';
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (ws) headers['X-Workspace-Id'] = ws;
    const r = await fetch(root + p, {
      method, headers,
      body: body !== undefined ? (raw ? body : JSON.stringify(body)) : undefined,
    });
    const text = await r.text();
    let parsed = null; try { parsed = JSON.parse(text); } catch { /* non-JSON / empty */ }
    return { status: r.status, body: parsed, text, headers: r.headers };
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

// org + OIDC IdP + a workspace owned by owner-1 + a project + a table pair.
export async function provision(app) {
  const { call, signIn } = app;
  const org = (await call('/api/organizations', { method: 'POST', body: { name: 'P4 Org' } })).body;
  await call(`/api/organizations/${org.id}/identity-providers`, {
    method: 'POST',
    body: { name: 'Corp OIDC', protocol: 'oidc', config: { issuer: OIDC_ISSUER, audience: OIDC_AUD, alg: 'HS256', secret: OIDC_SECRET } },
  });
  const ownerToken = await signIn(org.id, 'owner-1', 'owner@example.com');
  const ws = (await call(`/api/organizations/${org.id}/workspaces`, {
    method: 'POST', token: ownerToken, body: { name: 'P4 WS' },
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

// Invite a user with a role (as the owner) and sign them in -> their token.
export async function addMember(app, { org, ws, ownerToken }, subject, role) {
  const res = await app.call(`/api/workspaces/${ws.id}/members`, {
    method: 'POST', token: ownerToken, ws: ws.id, body: { subject, email: `${subject}@example.com`, role },
  });
  assert.equal(res.status, 201, `invite ${subject} as ${role}: ${res.text}`);
  return app.signIn(org.id, subject, `${subject}@example.com`);
}

// Enqueue a run on the seeded table pair and execute it (signed bundle).
export async function completedRun(app, ctx, token) {
  const enq = await app.call(`/api/table-pairs/${ctx.tp.id}/runs`, { method: 'POST', token, ws: ctx.ws.id, body: {} });
  assert.equal(enq.status, 202, `enqueue run: ${enq.text}`);
  await processNextRun(ctx.base);
  return enq.body.id;
}

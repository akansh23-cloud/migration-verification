// test/apikeys.test.js
// Scoped, revocable API keys over the real auth-ON app:
//   * create returns the raw key EXACTLY once (mapk_ prefix); listings never
//     expose the key or its hash;
//   * a key authenticates as a Bearer credential WITHOUT an X-Workspace-Id
//     header (it carries its own workspace) and is held to its exact scope set;
//   * a mismatched workspace header is 404; revocation makes the key 401;
//   * only owner/admin may manage keys (engineer/auditor/viewer are 403), and
//     non-grantable scopes are refused;
//   * create + revoke are recorded in the immutable audit log.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshAuthApp, provision, addMember } from './_harness4.js';

test('api keys: create returns the raw key once; listing is redacted', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const created = await app.call('/api/api-keys', {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { name: 'ci-pipeline', scopes: ['project:read', 'run:read', 'evidence:read'] },
    });
    assert.equal(created.status, 201, created.text);
    assert.ok(created.body.key && created.body.key.startsWith('mapk_'), 'raw key returned with mapk_ prefix');
    assert.ok(created.body.prefix.startsWith('mapk_'), 'a display prefix is stored');
    assert.deepEqual(created.body.scopes.sort(), ['evidence:read', 'project:read', 'run:read']);
    assert.equal(created.body.active, true);

    const list = await app.call('/api/api-keys', { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(list.status, 200);
    assert.equal(list.body.length, 1);
    assert.ok(!('key' in list.body[0]), 'listing never returns the raw key');
    assert.ok(!('key_hash' in list.body[0]) && !('keyHash' in list.body[0]), 'listing never returns the hash');
    // The raw key text must not be retrievable anywhere after creation.
    assert.ok(!list.text.includes(created.body.key), 'raw key absent from listing payload');
  } finally { app.srv.close(); }
});

test('api keys: authenticate headerless and are confined to their scopes', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    // A read-only key (project:read only).
    const key = (await app.call('/api/api-keys', {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { name: 'readonly', scopes: ['project:read'] },
    })).body.key;

    // Authenticates with NO X-Workspace-Id header (the key names its workspace).
    const inScope = await app.call('/api/projects', { token: key });
    assert.equal(inScope.status, 200, `project:read in scope, no ws header: ${inScope.text}`);

    // Out of scope -> 403 (project:create not granted).
    const outOfScope = await app.call('/api/projects', { method: 'POST', token: key, body: { name: 'nope' } });
    assert.equal(outOfScope.status, 403, 'project:create is not in scope');

    // A mismatched workspace header is 404 (no cross-workspace use).
    const mismatched = await app.call('/api/projects', { token: key, ws: 'ws_other' });
    assert.equal(mismatched.status, 404, 'mismatched workspace header rejected');
  } finally { app.srv.close(); }
});

test('api keys: revocation immediately rejects the key (401)', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const created = (await app.call('/api/api-keys', {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { name: 'temp', scopes: ['project:read'] },
    })).body;
    // Works before revocation.
    assert.equal((await app.call('/api/projects', { token: created.key })).status, 200);
    // Revoke.
    const del = await app.call(`/api/api-keys/${created.id}`, { method: 'DELETE', token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(del.status, 200, del.text);
    assert.equal(del.body.active, false);
    assert.ok(del.body.revokedAt, 'revokedAt set');
    // Rejected after revocation.
    assert.equal((await app.call('/api/projects', { token: created.key })).status, 401, 'revoked key is 401');
    // Revoke is idempotent.
    assert.equal((await app.call(`/api/api-keys/${created.id}`, { method: 'DELETE', token: ctx.ownerToken, ws: ctx.ws.id })).status, 200);
  } finally { app.srv.close(); }
});

test('api keys: only owner/admin may manage; non-grantable scopes refused', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const engineerTok = await addMember(app, ctx, 'eng-1', 'engineer');
    const auditorTok = await addMember(app, ctx, 'aud-1', 'auditor');
    const viewerTok = await addMember(app, ctx, 'view-1', 'viewer');
    const adminTok = await addMember(app, ctx, 'adm-1', 'admin');

    const mk = (tok) => app.call('/api/api-keys', {
      method: 'POST', token: tok, ws: ctx.ws.id, body: { name: 'k', scopes: ['project:read'] },
    });
    assert.equal((await mk(engineerTok)).status, 403, 'engineer cannot manage keys');
    assert.equal((await mk(auditorTok)).status, 403, 'auditor cannot manage keys');
    assert.equal((await mk(viewerTok)).status, 403, 'viewer cannot manage keys');
    assert.equal((await mk(adminTok)).status, 201, 'admin can manage keys');
    assert.equal((await mk(ctx.ownerToken)).status, 201, 'owner can manage keys');

    // Non-grantable scope (a key must not be able to mint more keys / admin).
    const bad = await app.call('/api/api-keys', {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { name: 'escalate', scopes: ['apikey:manage'] },
    });
    assert.equal(bad.status, 400, 'apikey:manage is not a grantable scope');
    const badWs = await app.call('/api/api-keys', {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { name: 'unknown', scopes: ['not:a:permission'] },
    });
    assert.equal(badWs.status, 400, 'unknown scope rejected');
  } finally { app.srv.close(); }
});

test('api keys: create + revoke are recorded in the audit log', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const created = (await app.call('/api/api-keys', {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { name: 'audited', scopes: ['project:read'] },
    })).body;
    await app.call(`/api/api-keys/${created.id}`, { method: 'DELETE', token: ctx.ownerToken, ws: ctx.ws.id });

    const createdEvents = await app.call('/api/audit?action=api_key.created', { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(createdEvents.status, 200);
    assert.ok(createdEvents.body.entries.some((e) => e.targetId === created.id), 'api_key.created audited');

    const revokedEvents = await app.call('/api/audit?action=api_key.revoked', { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.ok(revokedEvents.body.entries.some((e) => e.targetId === created.id), 'api_key.revoked audited');

    // The chain still verifies after these appends.
    const verify = await app.call('/api/audit/verify', { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(verify.body.ok, true, 'audit chain intact after key lifecycle');
  } finally { app.srv.close(); }
});

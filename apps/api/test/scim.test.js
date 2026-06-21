// test/scim.test.js
// SCIM 2.0 directory provisioning over the real auth-ON app. Proves:
//   * a scim:manage-scoped API KEY authenticates SCIM with NO workspace header
//     (the standard SCIM-client shape), and scim:manage is required (403 else);
//   * POST /Users provisions a membership at the requested role; a re-POST is
//     idempotent (reconciles the role, no duplicate);
//   * GET /Users supports `filter=userName eq "..."`;
//   * PATCH active:false and DELETE both DEPROVISION (membership removed),
//     reconciling against the real memberships table;
//   * Groups reflect the five roles, and a Group PATCH add-member assigns that
//     role (IdP group-driven role assignment);
//   * the last owner cannot be deprovisioned (409);
//   * provision + deprovision are recorded in the audit log.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshAuthApp, provision, addMember } from './_harness4.js';

// Mint a scim:manage-scoped API key (as owner) for headerless SCIM calls.
async function scimKeyFor(app, ctx) {
  const res = await app.call('/api/api-keys', {
    method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
    body: { name: 'idp-scim', scopes: ['scim:manage'] },
  });
  assert.equal(res.status, 201, res.text);
  return res.body.key;
}
const usersPath = '/api/scim/v2/Users';
const filterFor = (userName) => `${usersPath}?filter=${encodeURIComponent(`userName eq "${userName}"`)}`;

test('scim: a scim:manage API key authenticates headerless; scim:manage is required', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const key = await scimKeyFor(app, ctx);

    // Headerless list works with the key.
    const list = await app.call(usersPath, { token: key });
    assert.equal(list.status, 200, list.text);
    assert.equal(list.body.schemas[0], 'urn:ietf:params:scim:api:messages:2.0:ListResponse');

    // A key WITHOUT scim:manage is 403.
    const weakKey = (await app.call('/api/api-keys', {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { name: 'weak', scopes: ['project:read'] },
    })).body.key;
    assert.equal((await app.call(usersPath, { token: weakKey })).status, 403, 'project:read key cannot do SCIM');

    // An engineer session is 403 too (scim:manage is owner/admin only).
    const engineerTok = await addMember(app, ctx, 'eng-1', 'engineer');
    assert.equal((await app.call(usersPath, { token: engineerTok, ws: ctx.ws.id })).status, 403, 'engineer cannot do SCIM');
  } finally { app.srv.close(); }
});

test('scim: POST provisions a membership at a role; re-POST is idempotent', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const key = await scimKeyFor(app, ctx);

    // Provision alice as engineer.
    const created = await app.call(usersPath, {
      method: 'POST', token: key,
      body: { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'alice@corp', name: { givenName: 'Alice' }, roles: [{ value: 'engineer' }] },
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.userName, 'alice@corp');
    assert.equal(created.body.active, true);
    assert.equal(created.body.roles[0].value, 'engineer');
    const scimId = created.body.id;

    // Cross-check it landed in the REAL memberships table (members endpoint).
    const members = await app.call(`/api/workspaces/${ctx.ws.id}/members`, { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.ok(members.body.some((m) => m.user?.subject === 'alice@corp' && m.role === 'engineer'), 'membership created at engineer');

    // Re-POST with a different role reconciles (idempotent: same id, role updated, no dupe).
    const again = await app.call(usersPath, {
      method: 'POST', token: key,
      body: { userName: 'alice@corp', roles: [{ value: 'auditor' }] },
    });
    assert.equal(again.status, 200, 're-POST reconciles (200, not a new 201)');
    assert.equal(again.body.id, scimId, 'same SCIM id on reconcile');
    assert.equal(again.body.roles[0].value, 'auditor', 'role updated to auditor');

    // GET by id + filter both find exactly one.
    assert.equal((await app.call(`${usersPath}/${scimId}`, { token: key })).status, 200);
    const filtered = await app.call(filterFor('alice@corp'), { token: key });
    assert.equal(filtered.body.totalResults, 1, 'filter userName eq finds one');
    assert.equal(filtered.body.Resources[0].roles[0].value, 'auditor');
  } finally { app.srv.close(); }
});

test('scim: PATCH active:false and DELETE both deprovision', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const key = await scimKeyFor(app, ctx);
    const provisionUser = async (userName) => (await app.call(usersPath, {
      method: 'POST', token: key, body: { userName, roles: [{ value: 'viewer' }] },
    })).body;

    // PATCH active:false -> membership removed.
    const bob = await provisionUser('bob@corp');
    const patch = await app.call(`${usersPath}/${bob.id}`, {
      method: 'PATCH', token: key,
      body: { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', path: 'active', value: false }] },
    });
    assert.equal(patch.status, 200, patch.text);
    assert.equal(patch.body.active, false, 'reported inactive');
    assert.equal((await app.call(filterFor('bob@corp'), { token: key })).body.totalResults, 0, 'bob deprovisioned (no membership)');

    // DELETE -> membership removed.
    const carol = await provisionUser('carol@corp');
    const del = await app.call(`${usersPath}/${carol.id}`, { method: 'DELETE', token: key });
    assert.equal(del.status, 204, 'DELETE returns 204');
    assert.equal((await app.call(filterFor('carol@corp'), { token: key })).body.totalResults, 0, 'carol deprovisioned');
    // DELETE of an already-gone user is 404.
    assert.equal((await app.call(`${usersPath}/${carol.id}`, { method: 'DELETE', token: key })).status, 404);
  } finally { app.srv.close(); }
});

test('scim: Groups reflect the five roles; Group PATCH add-member assigns the role', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const key = await scimKeyFor(app, ctx);

    // The five role-groups exist.
    const groups = await app.call('/api/scim/v2/Groups', { token: key });
    assert.equal(groups.status, 200, groups.text);
    const names = groups.body.Resources.map((g) => g.displayName).sort();
    assert.deepEqual(names, ['admin', 'auditor', 'engineer', 'owner', 'viewer']);

    // Provision dave (default viewer), then add him to the 'admin' group.
    const dave = (await app.call(usersPath, { method: 'POST', token: key, body: { userName: 'dave@corp' } })).body;
    const grp = await app.call('/api/scim/v2/Groups/role_admin', {
      method: 'PATCH', token: key,
      body: { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'add', path: 'members', value: [{ value: dave.id }] }] },
    });
    assert.equal(grp.status, 200, grp.text);
    assert.ok(grp.body.members.some((m) => m.value === dave.id), 'dave now in the admin group');

    // The role actually changed in the directory view.
    const after = await app.call(filterFor('dave@corp'), { token: key });
    assert.equal(after.body.Resources[0].roles[0].value, 'admin', 'group membership drove the role to admin');
  } finally { app.srv.close(); }
});

test('scim: the last owner cannot be deprovisioned (409)', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app); // owner-1 is the sole owner
    const key = await scimKeyFor(app, ctx);
    const ownerScim = (await app.call(filterFor('owner-1'), { token: key })).body.Resources[0];
    assert.equal(ownerScim.roles[0].value, 'owner');

    const del = await app.call(`${usersPath}/${ownerScim.id}`, { method: 'DELETE', token: key });
    assert.equal(del.status, 409, 'cannot strand the workspace without an owner');
    // Still present.
    assert.equal((await app.call(filterFor('owner-1'), { token: key })).body.totalResults, 1);
  } finally { app.srv.close(); }
});

test('scim: provision + deprovision are recorded in the audit log; admin session also works', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    // An admin SESSION (with X-Workspace-Id) can also drive SCIM.
    const adminTok = await addMember(app, ctx, 'adm-1', 'admin');
    const created = await app.call(usersPath, {
      method: 'POST', token: adminTok, ws: ctx.ws.id, body: { userName: 'erin@corp', roles: [{ value: 'viewer' }] },
    });
    assert.equal(created.status, 201, created.text);
    await app.call(`${usersPath}/${created.body.id}`, { method: 'DELETE', token: adminTok, ws: ctx.ws.id });

    const prov = await app.call('/api/audit?action=scim.user.provisioned', { token: ctx.ownerToken, ws: ctx.ws.id });
    const deprov = await app.call('/api/audit?action=scim.user.deprovisioned', { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.ok(prov.body.entries.some((e) => e.targetId === created.body.id), 'scim.user.provisioned audited');
    assert.ok(deprov.body.entries.some((e) => e.targetId === created.body.id), 'scim.user.deprovisioned audited');

    // Chain still verifies after all the SCIM appends.
    assert.equal((await app.call('/api/audit/verify', { token: ctx.ownerToken, ws: ctx.ws.id })).body.ok, true);
  } finally { app.srv.close(); }
});

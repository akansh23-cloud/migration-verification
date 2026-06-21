// test/cutover.test.js
// Phase 5, feature 12: the cutover (go/no-go) approval workflow. A cutover is
// GATED — it cannot be marked "approved" until the run's verdict permits it
// (PASS, or WARN with an explicit override + reason; FAIL/ERROR/pending can
// never be approved) AND every required sign-off has been collected. Sign-offs,
// approvals, and rejections are written to the immutable audit log, so the gate
// state is reconstructed from that trail (the system-of-record). None of this
// touches a count, hash, verdict, or evidence object.
//
// Two layers are exercised:
//   (A) the PURE gate function (evaluateCutoverGate) — every verdict × override
//       × sign-off combination, no server;
//   (B) the workflow over the REAL Express app with auth ON — the FAIL hard
//       block, the WARN override path, the required-sign-offs gate (collected
//       across actors), what gets recorded in the audit log, and RBAC.

import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.MAP_AUTH_SECRET ||= Buffer.alloc(32, 9).toString('base64');
process.env.MAP_MASTER_KEY ||= Buffer.alloc(32, 13).toString('base64');

import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createServer } from '../src/server.js';
import { processNextRun } from '../src/worker.js';
import { _resetKeyCache } from '../src/crypto.js';
import { _resetEphemeralSecret } from '../src/auth/sessions.js';
import { _signOidcIdTokenHS256 } from '../src/auth/oidc.js';
import { evaluateCutoverGate, normalizeSignoffRoles } from '../src/cutover.js';

_resetKeyCache();
_resetEphemeralSecret();

// ---------------------------------------------------------------------------
// (A) the pure gate
// ---------------------------------------------------------------------------

test('cutover gate: PASS approves with no override and no required sign-offs', () => {
  const g = evaluateCutoverGate({ verdict: 'PASS' });
  assert.equal(g.ok, true);
  assert.equal(g.verdictEligible, true);
  assert.equal(g.overrideRequired, false);
  assert.deepEqual(g.missingSignoffs, []);
});

test('cutover gate: FAIL is never approvable, even with an override + reason', () => {
  const g = evaluateCutoverGate({ verdict: 'FAIL', override: true, overrideReason: 'we accept the risk' });
  assert.equal(g.ok, false);
  assert.equal(g.verdictEligible, false);
  assert.ok(g.reasons.some((r) => /FAIL/.test(r)));
});

test('cutover gate: ERROR, pending (null/undefined), and unknown verdicts are never approvable', () => {
  for (const v of ['ERROR', null, undefined, 'WEIRD']) {
    const g = evaluateCutoverGate({ verdict: v, override: true, overrideReason: 'x' });
    assert.equal(g.ok, false, `verdict ${v} should not be approvable`);
    assert.equal(g.verdictEligible, false);
  }
});

test('cutover gate: WARN requires an explicit override AND a non-empty reason (the override path)', () => {
  // no override at all
  const none = evaluateCutoverGate({ verdict: 'WARN' });
  assert.equal(none.ok, false);
  assert.equal(none.overrideRequired, true);
  // override flag but no reason
  assert.equal(evaluateCutoverGate({ verdict: 'WARN', override: true }).ok, false);
  // override flag with a blank reason
  assert.equal(evaluateCutoverGate({ verdict: 'WARN', override: true, overrideReason: '   ' }).ok, false);
  // override + a real reason -> approvable
  const ok = evaluateCutoverGate({ verdict: 'WARN', override: true, overrideReason: 'divergences are cosmetic' });
  assert.equal(ok.ok, true);
  assert.equal(ok.overrideApplied, true);
});

test('cutover gate: required sign-offs must ALL be collected (case-insensitive, order-independent)', () => {
  const required = ['data-owner', 'Security'];
  const partial = evaluateCutoverGate({ verdict: 'PASS', requiredSignoffs: required, collectedSignoffs: ['data-owner'] });
  assert.equal(partial.ok, false);
  assert.deepEqual(partial.missingSignoffs, ['security']);
  const complete = evaluateCutoverGate({ verdict: 'PASS', requiredSignoffs: required, collectedSignoffs: ['SECURITY', 'Data-Owner', 'data-owner'] });
  assert.equal(complete.ok, true);
  assert.deepEqual(complete.missingSignoffs, []);
});

test('cutover gate: the verdict and sign-off conditions are independent (both must hold)', () => {
  // a properly-overridden WARN that is still missing a sign-off -> blocked
  const g = evaluateCutoverGate({ verdict: 'WARN', override: true, overrideReason: 'ok', requiredSignoffs: ['qa'], collectedSignoffs: [] });
  assert.equal(g.verdictEligible, true);
  assert.equal(g.ok, false);
  assert.deepEqual(g.missingSignoffs, ['qa']);
});

test('normalizeSignoffRoles: dedupes, trims, lower-cases, and accepts CSV or array', () => {
  assert.deepEqual(normalizeSignoffRoles('Data-Owner, security ,DATA-OWNER, '), ['data-owner', 'security']);
  assert.deepEqual(normalizeSignoffRoles(['A', 'a', ' b ']), ['a', 'b']);
  assert.deepEqual(normalizeSignoffRoles(''), []);
  assert.deepEqual(normalizeSignoffRoles(null), []);
});

// ---------------------------------------------------------------------------
// (B) the workflow over the real app (auth ON)
// ---------------------------------------------------------------------------

const OIDC_SECRET = 'cutover-oidc-secret';
const OIDC_ISSUER = 'https://idp.cutover.example.com';
const OIDC_AUD = 'map';

// tiny deterministic fixtures (committed under test/fixtures) -> known verdicts:
//   recon_match.csv   == source  -> PASS
//   recon_addcol.csv  adds a column -> WARN (schema drift, low severity)
//   recon_changed.csv changes a value -> FAIL
const SRC = 'apps/api/test/fixtures/recon_src.csv';
const PASS_TGT = 'apps/api/test/fixtures/recon_match.csv';
const WARN_TGT = 'apps/api/test/fixtures/recon_addcol.csv';
const FAIL_TGT = 'apps/api/test/fixtures/recon_changed.csv';

function idTokenFor(subject, email) {
  const now = Math.floor(Date.now() / 1000);
  return _signOidcIdTokenHS256(
    { iss: OIDC_ISSUER, aud: OIDC_AUD, sub: subject, email, name: subject, iat: now, exp: now + 3600 },
    OIDC_SECRET
  );
}

async function freshAuthApp(serverOpts = {}) {
  const base = createStore(await openDb(':memory:'));
  const app = createServer(base, { authEnabled: true, ...serverOpts });
  const srv = await new Promise((r) => { const x = app.listen(0, () => r(x)); });
  const root = `http://127.0.0.1:${srv.address().port}`;
  const call = async (p, { method = 'GET', token, ws, body } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (ws) headers['X-Workspace-Id'] = ws;
    const r = await fetch(root + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let parsed = null; try { parsed = JSON.parse(text); } catch { /* non-JSON */ }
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

// org + OIDC IdP + an owner + a workspace + a project (no table pair — runs are
// created per-test from the fixtures so each can target a known verdict).
async function provision(app) {
  const { call, signIn } = app;
  const org = (await call('/api/organizations', { method: 'POST', body: { name: 'Cutover Org' } })).body;
  await call(`/api/organizations/${org.id}/identity-providers`, {
    method: 'POST',
    body: { name: 'Corp OIDC', protocol: 'oidc', config: { issuer: OIDC_ISSUER, audience: OIDC_AUD, alg: 'HS256', secret: OIDC_SECRET } },
  });
  const ownerToken = await signIn(org.id, 'owner-1', 'owner@example.com');
  const ws = (await call(`/api/organizations/${org.id}/workspaces`, {
    method: 'POST', token: ownerToken, body: { name: 'Cutover WS' },
  })).body;
  const project = (await call('/api/projects', { method: 'POST', token: ownerToken, ws: ws.id, body: { name: 'Proj' } })).body;
  return { org, ws, project, ownerToken, base: app.base };
}

async function addMember(app, { org, ws, ownerToken }, subject, role) {
  const res = await app.call(`/api/workspaces/${ws.id}/members`, {
    method: 'POST', token: ownerToken, ws: ws.id, body: { subject, email: `${subject}@example.com`, role },
  });
  assert.equal(res.status, 201, `invite ${subject} as ${role}: ${res.text}`);
  return app.signIn(org.id, subject, `${subject}@example.com`);
}

// Create a table pair against a fixture target, trigger a run, execute it, and
// return the completed run object.
async function makeRun(app, ctx, token, target) {
  const tp = (await app.call(`/api/projects/${ctx.project.id}/table-pairs`, {
    method: 'POST', token, ws: ctx.ws.id,
    body: {
      name: 'pair-' + Math.random().toString(36).slice(2),
      source: { type: 'csv', path: SRC },
      target: { type: 'csv', path: target },
      keyColumns: ['id'], rules: {},
    },
  })).body;
  const enq = await app.call(`/api/table-pairs/${tp.id}/runs`, { method: 'POST', token, ws: ctx.ws.id, body: {} });
  assert.equal(enq.status, 202, enq.text);
  await processNextRun(app.base);
  return (await app.call(`/api/runs/${enq.body.id}`, { token, ws: ctx.ws.id })).body;
}

test('cutover (HTTP): a FAIL run cannot be approved even with an override (409) and nothing is recorded; a rejection is always allowed', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const run = await makeRun(app, ctx, ctx.ownerToken, FAIL_TGT);
    assert.equal(run.verdict, 'FAIL');

    const blocked = await app.call(`/api/runs/${run.id}/cutover`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { decision: 'approved', override: true, overrideReason: 'we really want to go' },
    });
    assert.equal(blocked.status, 409, blocked.text);
    assert.equal(blocked.body.details.verdictEligible, false);

    // the gate wrote NO approval entry
    const approved = (await app.call('/api/audit?action=cutover.approved', { token: ctx.ownerToken, ws: ctx.ws.id })).body.entries;
    assert.equal(approved.length, 0);

    // a no-go (rejection) needs no gate and is audited
    const reject = await app.call(`/api/runs/${run.id}/cutover`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { decision: 'rejected', note: 'value corruption' },
    });
    assert.equal(reject.status, 201, reject.text);
    const rejected = (await app.call('/api/audit?action=cutover.rejected', { token: ctx.ownerToken, ws: ctx.ws.id })).body.entries;
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].metadata.verdict, 'FAIL');
  } finally { app.srv.close(); }
});

test('cutover (HTTP): a WARN run is blocked without an override and approves WITH override + reason (recorded in the audit log)', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const run = await makeRun(app, ctx, ctx.ownerToken, WARN_TGT);
    assert.equal(run.verdict, 'WARN');

    // no override -> blocked, and the response says an override is required
    const noOverride = await app.call(`/api/runs/${run.id}/cutover`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { decision: 'approved' },
    });
    assert.equal(noOverride.status, 409);
    assert.equal(noOverride.body.details.overrideRequired, true);

    // override flag but no reason -> still blocked
    const noReason = await app.call(`/api/runs/${run.id}/cutover`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { decision: 'approved', override: true },
    });
    assert.equal(noReason.status, 409);

    // override + reason -> approved
    const ok = await app.call(`/api/runs/${run.id}/cutover`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { decision: 'approved', override: true, overrideReason: 'added column is intentional; divergences cosmetic' },
    });
    assert.equal(ok.status, 201, ok.text);
    assert.equal(ok.body.gate.override, true);

    const entry = (await app.call('/api/audit?action=cutover.approved', { token: ctx.ownerToken, ws: ctx.ws.id })).body.entries[0];
    assert.equal(entry.metadata.verdict, 'WARN');
    assert.equal(entry.metadata.override, true);
    assert.match(entry.metadata.overrideReason, /cosmetic/);
  } finally { app.srv.close(); }
});

test('cutover (HTTP): required sign-offs gate — approval blocked until every sign-off is collected (across actors), then recorded', async () => {
  const app = await freshAuthApp({ cutoverRequiredSignoffs: ['data-owner', 'security'] });
  try {
    const ctx = await provision(app);
    const adminTok = await addMember(app, ctx, 'admin-signer', 'admin');
    const run = await makeRun(app, ctx, ctx.ownerToken, PASS_TGT);
    assert.equal(run.verdict, 'PASS');

    // PASS, but no sign-offs collected -> blocked on BOTH required roles
    const early = await app.call(`/api/runs/${run.id}/cutover`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { decision: 'approved' },
    });
    assert.equal(early.status, 409, early.text);
    assert.equal(early.body.details.verdictEligible, true); // verdict is fine; sign-offs are not
    assert.deepEqual([...early.body.details.missingSignoffs].sort(), ['data-owner', 'security']);

    // the read-only status endpoint agrees
    const status0 = (await app.call(`/api/runs/${run.id}/cutover`, { token: ctx.ownerToken, ws: ctx.ws.id })).body;
    assert.equal(status0.eligibleToApprove, false);
    assert.equal(status0.decision, null);
    assert.deepEqual([...status0.missingSignoffs].sort(), ['data-owner', 'security']);

    // owner signs off as data-owner
    const s1 = await app.call(`/api/runs/${run.id}/cutover/signoffs`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { role: 'data-owner', note: 'counts verified' },
    });
    assert.equal(s1.status, 201, s1.text);
    assert.deepEqual(s1.body.missingSignoffs, ['security']);

    // still one sign-off short
    const mid = await app.call(`/api/runs/${run.id}/cutover`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { decision: 'approved' },
    });
    assert.equal(mid.status, 409);
    assert.deepEqual(mid.body.details.missingSignoffs, ['security']);

    // a DIFFERENT actor (admin) signs off as Security (case-insensitive)
    const s2 = await app.call(`/api/runs/${run.id}/cutover/signoffs`, {
      method: 'POST', token: adminTok, ws: ctx.ws.id, body: { role: 'Security' },
    });
    assert.equal(s2.status, 201, s2.text);
    assert.deepEqual(s2.body.missingSignoffs, []);

    // now eligible
    const statusReady = (await app.call(`/api/runs/${run.id}/cutover`, { token: ctx.ownerToken, ws: ctx.ws.id })).body;
    assert.equal(statusReady.eligibleToApprove, true);
    assert.deepEqual([...statusReady.collectedSignoffs].sort(), ['data-owner', 'security']);

    // approve -> 201; the approval records the sign-offs that were collected
    const ok = await app.call(`/api/runs/${run.id}/cutover`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { decision: 'approved', note: 'go' },
    });
    assert.equal(ok.status, 201, ok.text);
    const entry = (await app.call('/api/audit?action=cutover.approved', { token: ctx.ownerToken, ws: ctx.ws.id })).body.entries[0];
    assert.deepEqual([...entry.metadata.signoffs].sort(), ['data-owner', 'security']);
    assert.deepEqual([...entry.metadata.requiredSignoffs].sort(), ['data-owner', 'security']);

    // status reflects the recorded decision + decider
    const statusFinal = (await app.call(`/api/runs/${run.id}/cutover`, { token: ctx.ownerToken, ws: ctx.ws.id })).body;
    assert.equal(statusFinal.decision, 'approved');
    assert.equal(statusFinal.decidedBy, 'owner-1');

    // the whole trail (two sign-offs + the approval) still verifies end-to-end
    const verify = await app.call('/api/audit/verify', { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(verify.status, 200);
    assert.equal(verify.body.ok, true);
  } finally { app.srv.close(); }
});

test('cutover (HTTP): RBAC — sign-off + decision require cutover:approve (owner/admin); status read needs only run:read', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const run = await makeRun(app, ctx, ctx.ownerToken, PASS_TGT);

    const adminTok = await addMember(app, ctx, 'a1', 'admin');
    const engineerTok = await addMember(app, ctx, 'e1', 'engineer');
    const auditorTok = await addMember(app, ctx, 'au1', 'auditor');
    const viewerTok = await addMember(app, ctx, 'v1', 'viewer');

    const tryDecision = (tok) => app.call(`/api/runs/${run.id}/cutover`, { method: 'POST', token: tok, ws: ctx.ws.id, body: { decision: 'rejected', note: 'x' } }).then((r) => r.status);
    const trySignoff = (tok) => app.call(`/api/runs/${run.id}/cutover/signoffs`, { method: 'POST', token: tok, ws: ctx.ws.id, body: { role: 'qa' } }).then((r) => r.status);
    const tryStatus = (tok) => app.call(`/api/runs/${run.id}/cutover`, { token: tok, ws: ctx.ws.id }).then((r) => r.status);

    // owner + admin can decide / sign off
    assert.equal(await tryDecision(ctx.ownerToken), 201);
    assert.equal(await trySignoff(adminTok), 201);
    // engineer / auditor / viewer cannot (no cutover:approve)
    assert.equal(await tryDecision(engineerTok), 403);
    assert.equal(await trySignoff(engineerTok), 403);
    assert.equal(await tryDecision(auditorTok), 403);
    assert.equal(await trySignoff(viewerTok), 403);
    // but any role may READ the go/no-go status (run:read)
    assert.equal(await tryStatus(viewerTok), 200);
    assert.equal(await tryStatus(auditorTok), 200);
  } finally { app.srv.close(); }
});

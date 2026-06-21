// test/signing.test.js
// Phase 3, feature 7: Ed25519-signed evidence + the OFFLINE verifier. The engine
// computes the deterministic evidenceHash; the service WRAPS it with a detached
// Ed25519 signature written into the bundle as signature.json. An auditor can
// then confirm provenance with no service, no network, no DB — only the public
// key. This proves:
//
//   (a) a completed run carries a signature, signature.json exists in the bundle,
//       and GET /api/runs/:id/signature returns a well-formed payload;
//   (b) offline verify (engine's verifyEvidenceSignature over the bundle) -> ok:true;
//   (c) tampering is caught — mutate reconciliation -> hashMatches:false; flip a
//       signature byte -> signatureValid:false;
//   (d) pinning a trusted public key: the bundle's own key passes; a different
//       key -> keyTrusted:false;
//   (e) determinism — Ed25519 over the same hash is byte-identical, and signing
//       never changes the evidenceHash;
//   (f) the standalone verify-evidence CLI exits 0 on a good bundle and non-zero
//       on a tampered one.
//
// Determinism note: signing is always-on. No MAP_SIGNING_KEY is set here, so the
// service auto-generates a laptop key (persisted under <artifacts>/signing.key)
// and caches it for the process — every signature in this file uses that one key,
// whose public half we read back via getPublicKeyInfo() to pin against.
// node:test isolates this FILE in its own process.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

process.env.MAP_AUTH_SECRET ||= Buffer.alloc(32, 9).toString('base64');
process.env.MAP_MASTER_KEY ||= Buffer.alloc(32, 13).toString('base64');

import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createServer } from '../src/server.js';
import { processNextRun } from '../src/worker.js';
import { RUNS_DIR } from '../src/config.js';
import { signEvidenceHash, getPublicKeyInfo } from '../src/signing.js';
import { _resetKeyCache } from '../src/crypto.js';
import { _resetEphemeralSecret } from '../src/auth/sessions.js';
import { _signOidcIdTokenHS256 } from '../src/auth/oidc.js';
import { verifyEvidenceSignature } from '@map/verification-engine';

_resetKeyCache();
_resetEphemeralSecret();

// REPO_ROOT = <artifacts>/runs -> <artifacts> -> repo root; locate the engine CLI.
const REPO_ROOT = path.resolve(RUNS_DIR, '..', '..');
const VERIFY_CLI = path.join(REPO_ROOT, 'packages/verification-engine/bin/verify-evidence.js');

const OIDC_SECRET = 'signing-oidc-secret';
const OIDC_ISSUER = 'https://idp.signing.example.com';
const OIDC_AUD = 'map';

function idTokenFor(subject, email) {
  const now = Math.floor(Date.now() / 1000);
  return _signOidcIdTokenHS256(
    { iss: OIDC_ISSUER, aud: OIDC_AUD, sub: subject, email, name: subject, iat: now, exp: now + 3600 },
    OIDC_SECRET
  );
}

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
    let parsed = null; try { parsed = JSON.parse(text); } catch { /* non-JSON */ }
    return { status: r.status, body: parsed, text };
  };
  const signIn = async (organizationId, subject, email) => {
    const res = await call('/api/auth/oidc/callback', {
      method: 'POST', body: { organizationId, idToken: idTokenFor(subject, email) },
    });
    assert.equal(res.status, 201, `sign-in for ${subject}: ${res.text}`);
    return res.body.token;
  };
  return { base, srv, root, call, signIn };
}

async function provision(app) {
  const { call, signIn } = app;
  const org = (await call('/api/organizations', { method: 'POST', body: { name: 'Signing Org' } })).body;
  await call(`/api/organizations/${org.id}/identity-providers`, {
    method: 'POST',
    body: { name: 'Corp OIDC', protocol: 'oidc', config: { issuer: OIDC_ISSUER, audience: OIDC_AUD, alg: 'HS256', secret: OIDC_SECRET } },
  });
  const ownerToken = await signIn(org.id, 'owner-1', 'owner@example.com');
  const ws = (await call(`/api/organizations/${org.id}/workspaces`, {
    method: 'POST', token: ownerToken, body: { name: 'Signing WS' },
  })).body;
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

async function completedRun(app, ctx, token) {
  const enq = await app.call(`/api/table-pairs/${ctx.tp.id}/runs`, { method: 'POST', token, ws: ctx.ws.id, body: {} });
  assert.equal(enq.status, 202, `enqueue run: ${enq.text}`);
  await processNextRun(ctx.base);
  return enq.body.id;
}

// Read the bundle's reconciliation.json + signature.json over the HTTP API.
async function fetchBundle(app, ctx, runId, token) {
  const recRes = await app.call(`/api/runs/${runId}/evidence`, { token, ws: ctx.ws.id });
  assert.equal(recRes.status, 200, `evidence download: ${recRes.text}`);
  const sigRes = await app.call(`/api/runs/${runId}/signature`, { token, ws: ctx.ws.id });
  assert.equal(sigRes.status, 200, `signature download: ${sigRes.text}`);
  return { reconciliation: recRes.body, signature: sigRes.body };
}

// ---------------------------------------------------------------------------
// (a) signature is produced + surfaced
// ---------------------------------------------------------------------------

test('signing: a completed run carries a signature, signature.json exists, GET /signature is well-formed', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const runId = await completedRun(app, ctx, ctx.ownerToken);

    const run = (await app.call(`/api/runs/${runId}`, { token: ctx.ownerToken, ws: ctx.ws.id })).body;
    assert.ok(run.signature, 'run exposes a signature block');
    assert.equal(run.signature.alg, 'ed25519');
    assert.equal(run.signature.keyId, 'default');
    assert.ok(run.signature.publicKey, 'public key present');
    assert.ok(run.signature.signature, 'signature present');
    assert.equal(run.links.signature, `/api/runs/${runId}/signature`);

    // signature.json exists on disk in the bundle.
    const bundleDir = path.join(RUNS_DIR, runId);
    assert.ok(fs.existsSync(path.join(bundleDir, 'signature.json')), 'signature.json written into the bundle');

    // the downloadable payload is the full schema and signs the run's evidenceHash.
    const sig = (await app.call(`/api/runs/${runId}/signature`, { token: ctx.ownerToken, ws: ctx.ws.id })).body;
    for (const k of ['alg', 'keyId', 'publicKey', 'evidenceHash', 'signature', 'signedAt']) {
      assert.ok(sig[k] != null, `signature.json has "${k}"`);
    }
    assert.equal(sig.evidenceHash, run.evidenceHash, 'signed hash == the run evidenceHash');
    assert.match(sig.evidenceHash, /^sha256:[0-9a-f]{64}$/);
  } finally { app.srv.close(); }
});

// ---------------------------------------------------------------------------
// (b) offline verification passes
// ---------------------------------------------------------------------------

test('signing: offline verifyEvidenceSignature over the bundle returns ok:true', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const runId = await completedRun(app, ctx, ctx.ownerToken);
    const { reconciliation, signature } = await fetchBundle(app, ctx, runId, ctx.ownerToken);

    const result = verifyEvidenceSignature({ reconciliation, signature });
    assert.equal(result.ok, true, `expected valid bundle: ${result.reason}`);
    assert.equal(result.checks.hasSignature, true);
    assert.equal(result.checks.hashMatches, true);
    assert.equal(result.checks.signatureValid, true);
    assert.equal(result.recomputedHash, signature.evidenceHash);
  } finally { app.srv.close(); }
});

// ---------------------------------------------------------------------------
// (c) tamper detection
// ---------------------------------------------------------------------------

test('signing: tampering is caught — mutated reconciliation -> hashMatches:false; flipped signature -> signatureValid:false', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const runId = await completedRun(app, ctx, ctx.ownerToken);
    const { reconciliation, signature } = await fetchBundle(app, ctx, runId, ctx.ownerToken);

    // 1) Alter the evidence content (flip the verdict). The recomputed hash no
    // longer matches the signed hash -> hashMatches:false (and ok:false).
    const tamperedRec = JSON.parse(JSON.stringify(reconciliation));
    tamperedRec.verdict = reconciliation.verdict === 'PASS' ? 'FAIL' : 'PASS';
    const r1 = verifyEvidenceSignature({ reconciliation: tamperedRec, signature });
    assert.equal(r1.ok, false);
    assert.equal(r1.checks.hashMatches, false);

    // 2) Flip a byte in the signature itself (content untouched, so hashMatches
    // still true) -> the Ed25519 check fails -> signatureValid:false.
    const sigBytes = Buffer.from(signature.signature, 'base64');
    sigBytes[0] ^= 0x01;
    const tamperedSig = { ...signature, signature: sigBytes.toString('base64') };
    const r2 = verifyEvidenceSignature({ reconciliation, signature: tamperedSig });
    assert.equal(r2.ok, false);
    assert.equal(r2.checks.hashMatches, true, 'content unchanged so the hash still matches');
    assert.equal(r2.checks.signatureValid, false);
  } finally { app.srv.close(); }
});

// ---------------------------------------------------------------------------
// (d) pinned trusted key
// ---------------------------------------------------------------------------

test('signing: pinning the trusted public key — own key passes, a different key -> keyTrusted:false', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const runId = await completedRun(app, ctx, ctx.ownerToken);
    const { reconciliation, signature } = await fetchBundle(app, ctx, runId, ctx.ownerToken);

    // The service's real public key (what an auditor would pin out-of-band) is
    // also reachable at GET /api/signing-key (no auth).
    const pub = (await app.call('/api/signing-key')).body;
    assert.equal(pub.alg, 'ed25519');
    assert.equal(pub.publicKey, signature.publicKey, 'GET /api/signing-key matches the bundle key');

    // Pinning the correct key passes.
    const good = verifyEvidenceSignature({ reconciliation, signature, trustedPublicKey: pub.publicKey });
    assert.equal(good.ok, true, good.reason);
    assert.equal(good.checks.keyTrusted, true);

    // Pinning a DIFFERENT key fails at the trust gate (before/independent of the
    // signature math): an attacker re-signing altered evidence with their own key
    // must not pass an auditor who pinned the real key.
    const otherPubDer = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const bad = verifyEvidenceSignature({ reconciliation, signature, trustedPublicKey: otherPubDer });
    assert.equal(bad.ok, false);
    assert.equal(bad.checks.keyTrusted, false);
  } finally { app.srv.close(); }
});

// ---------------------------------------------------------------------------
// (e) determinism
// ---------------------------------------------------------------------------

test('signing: Ed25519 over the same hash is byte-identical, and signing never changes the evidenceHash', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const runId = await completedRun(app, ctx, ctx.ownerToken);
    const { reconciliation, signature } = await fetchBundle(app, ctx, runId, ctx.ownerToken);

    // Re-signing the same hash with the same (process-cached) key yields the
    // exact same signature bytes — Ed25519 is deterministic.
    const a = signEvidenceHash(signature.evidenceHash);
    const b = signEvidenceHash(signature.evidenceHash);
    assert.equal(a.signature, b.signature, 'two signings of the same hash match');
    assert.equal(a.signature, signature.signature, 'matches the signature the runner produced');

    // Signing wraps the hash; it does not (and must not) change it. The hash the
    // engine recomputes from the evidence equals what was signed and what the run
    // recorded.
    const recomputed = verifyEvidenceSignature({ reconciliation, signature }).recomputedHash;
    const run = (await app.call(`/api/runs/${runId}`, { token: ctx.ownerToken, ws: ctx.ws.id })).body;
    assert.equal(recomputed, signature.evidenceHash);
    assert.equal(recomputed, run.evidenceHash);
    assert.equal(getPublicKeyInfo().publicKey, signature.publicKey, 'one signing identity');
  } finally { app.srv.close(); }
});

// ---------------------------------------------------------------------------
// (e2) the HTTP verify endpoint checks the SIGNATURE, not just the hash
// ---------------------------------------------------------------------------

test('signing: GET /api/runs/:id/verify confirms a valid Ed25519 signature', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const runId = await completedRun(app, ctx, ctx.ownerToken);

    const res = await app.call(`/api/runs/${runId}/verify`, { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.verified, true);
    assert.equal(res.body.matchesRecorded, true);
    assert.equal(res.body.recordedEvidenceHash, res.body.recomputedEvidenceHash);
    assert.equal(res.body.signature.present, true);
    assert.equal(res.body.signature.hashMatches, true);
    assert.equal(res.body.signature.valid, true);
    assert.equal(res.body.signature.alg, 'ed25519');
    assert.ok(res.body.signature.publicKey, 'verify response surfaces the public key');
  } finally { app.srv.close(); }
});

test('signing: GET /api/runs/:id/verify catches a tampered on-disk evidence bundle', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const runId = await completedRun(app, ctx, ctx.ownerToken);

    // Tamper the stored reconciliation.json (flip the verdict). The recompute no
    // longer matches the recorded hash AND the signature no longer covers it.
    const recPath = path.join(RUNS_DIR, runId, 'reconciliation.json');
    const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
    rec.verdict = rec.verdict === 'PASS' ? 'FAIL' : 'PASS';
    fs.writeFileSync(recPath, JSON.stringify(rec, null, 2));

    const res = await app.call(`/api/runs/${runId}/verify`, { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(res.status, 409);
    assert.equal(res.body.verified, false);
    assert.equal(res.body.matchesRecorded, false);
    assert.equal(res.body.signature.hashMatches, false);
    assert.ok(res.body.reason, 'a reason is reported');
  } finally { app.srv.close(); }
});

// ---------------------------------------------------------------------------
// (f) the standalone CLI (exit codes)
// ---------------------------------------------------------------------------

test('signing: verify-evidence CLI exits 0 on a good bundle and non-zero on a tampered one', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const runId = await completedRun(app, ctx, ctx.ownerToken);
    const bundleDir = path.join(RUNS_DIR, runId);
    assert.ok(fs.existsSync(path.join(bundleDir, 'reconciliation.json')));
    assert.ok(fs.existsSync(path.join(bundleDir, 'signature.json')));

    // VALID bundle -> exit 0.
    const out = execFileSync('node', [VERIFY_CLI, bundleDir, '--json'], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);

    // Tamper a COPY (never mutate the real bundle) -> exit non-zero (1).
    const tmpDir = fs.mkdtempSync(path.join(REPO_ROOT, 'artifacts', 'tmp-verify-'));
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(bundleDir, 'reconciliation.json'), 'utf8'));
      rec.verdict = rec.verdict === 'PASS' ? 'FAIL' : 'PASS';
      fs.writeFileSync(path.join(tmpDir, 'reconciliation.json'), JSON.stringify(rec, null, 2));
      fs.copyFileSync(path.join(bundleDir, 'signature.json'), path.join(tmpDir, 'signature.json'));

      let status = 0;
      try {
        execFileSync('node', [VERIFY_CLI, tmpDir], { encoding: 'utf8', stdio: 'pipe' });
      } catch (e) {
        status = e.status;
      }
      assert.equal(status, 1, 'tampered bundle exits 1');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally { app.srv.close(); }
});

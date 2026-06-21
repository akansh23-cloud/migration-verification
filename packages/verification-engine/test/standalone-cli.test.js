// standalone-cli.test.js
// Proves the engine + offline verifier run FULLY STANDALONE — only the engine
// workspace and Node built-ins, no service, no network, no database, no cloud
// driver. This is the auditor's reality: they receive a bundle and verify it on
// a laptop.
//
// Flow (all child processes run with cwd = the engine package and an empty
// NODE_PATH, so nothing can leak in from an ambient global module dir):
//   1. `bin/reconcile.js` on the bundled example pair -> reconciliation.json + report.html
//   2. sign the bundle with an EPHEMERAL Ed25519 key using only node:crypto,
//      writing signature.json in the exact schema the service emits (the engine
//      signs nothing; we mint a throwaway key here to stand in for the service)
//   3. `bin/verify-evidence.js <bundle>` -> exit 0, VALID, all checks pass
//   4. pin the real public key -> still valid; pin a DIFFERENT key -> keyTrusted:false
//   5. tamper with reconciliation.json -> exit 1, INVALID, hashMatches:false
//
// We import `evidenceHash` from the engine itself to compute what to sign, so
// the auditor's recompute (same function) is byte-identical by construction.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { evidenceHash, ENGINE_VERSION, RECONCILIATION_FILE, SIGNATURE_FILE } from '../index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const RECONCILE_CLI = path.join(PKG_ROOT, 'bin', 'reconcile.js');
const VERIFY_CLI = path.join(PKG_ROOT, 'bin', 'verify-evidence.js');
const EX = (f) => path.join(PKG_ROOT, 'examples', f);

// Run a CLI standalone: cwd = engine package, NODE_PATH emptied.
function runCli(scriptPath, args) {
  const r = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: PKG_ROOT,
    encoding: 'utf8',
    env: { ...process.env, NODE_PATH: '' },
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'map-standalone-'));
}

// Produce a signed bundle in `dir` from the example pair. Returns the ephemeral
// keypair and the signed hash. Uses only node:crypto + the engine.
function reconcileAndSign(dir, { target } = {}) {
  const tgt = target || EX('target_clean.csv');
  const rec = runCli(RECONCILE_CLI, [
    '--source', EX('source.csv'),
    '--target', tgt,
    '--key', 'id',
    '--types', EX('types.json'),
    '--out', dir,
  ]);
  assert.equal(rec.status, 0, `reconcile CLI failed:\n${rec.stderr}`);

  const reconPath = path.join(dir, RECONCILIATION_FILE);
  assert.ok(fs.existsSync(reconPath), 'reconcile must write reconciliation.json');
  assert.ok(fs.existsSync(path.join(dir, 'report.html')), 'reconcile must write report.html');

  const reconciliation = JSON.parse(fs.readFileSync(reconPath, 'utf8'));
  const hash = evidenceHash(reconciliation); // exactly what the verifier recomputes

  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const signature = crypto.sign(null, Buffer.from(hash, 'utf8'), privateKey).toString('base64');
  const publicKeyB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

  fs.writeFileSync(path.join(dir, SIGNATURE_FILE), JSON.stringify({
    alg: 'ed25519',
    keyId: 'standalone-test-key',
    publicKey: publicKeyB64,
    evidenceHash: hash,
    signature,
    signedAt: new Date().toISOString(),
    engineVersion: ENGINE_VERSION,
  }, null, 2));

  return { hash, privateKey, publicKey, publicKeyB64, verdict: reconciliation.verdict };
}

test('reconcile CLI runs standalone and writes a bundle (clean pair -> PASS)', () => {
  const dir = tmpdir();
  const { verdict } = reconcileAndSign(dir);
  assert.equal(verdict, 'PASS'); // verification is about tamper, not verdict — but confirm the pair
});

test('verify-evidence CLI validates a good bundle offline (exit 0, all checks pass)', () => {
  const dir = tmpdir();
  const { hash } = reconcileAndSign(dir);

  const json = runCli(VERIFY_CLI, [dir, '--json']);
  assert.equal(json.status, 0, `verify should exit 0:\n${json.stderr}`);
  const res = JSON.parse(json.stdout);
  assert.equal(res.ok, true);
  assert.equal(res.recomputedHash, hash);
  assert.equal(res.signedHash, hash);
  assert.equal(res.checks.hashMatches, true);
  assert.equal(res.checks.signatureValid, true);

  // human-readable path too
  const human = runCli(VERIFY_CLI, [dir]);
  assert.equal(human.status, 0);
  assert.match(human.stdout, /VALID/);
});

test('verify-evidence CLI honours a pinned public key (match passes, mismatch fails)', () => {
  const dir = tmpdir();
  const { publicKey } = reconcileAndSign(dir);

  // pin the REAL key (PEM file) -> valid
  const goodPem = path.join(dir, 'trusted_good.pem');
  fs.writeFileSync(goodPem, publicKey.export({ type: 'spki', format: 'pem' }));
  const pinnedOk = runCli(VERIFY_CLI, [dir, '--pubkey', goodPem, '--json']);
  assert.equal(pinnedOk.status, 0, `pinned-correct key should pass:\n${pinnedOk.stderr}`);
  assert.equal(JSON.parse(pinnedOk.stdout).checks.keyTrusted, true);

  // pin a DIFFERENT key -> keyTrusted:false, non-zero exit
  const { publicKey: otherKey } = crypto.generateKeyPairSync('ed25519');
  const badPem = path.join(dir, 'trusted_other.pem');
  fs.writeFileSync(badPem, otherKey.export({ type: 'spki', format: 'pem' }));
  const pinnedBad = runCli(VERIFY_CLI, [dir, '--pubkey', badPem, '--json']);
  assert.notEqual(pinnedBad.status, 0, 'pinned-wrong key must fail');
  const badRes = JSON.parse(pinnedBad.stdout);
  assert.equal(badRes.ok, false);
  assert.equal(badRes.checks.keyTrusted, false);
});

test('verify-evidence CLI catches tampering (mutated reconciliation.json -> exit 1, hashMatches:false)', () => {
  const dir = tmpdir();
  reconcileAndSign(dir);

  // Alter an authoritative count after signing — the recomputed hash diverges.
  const reconPath = path.join(dir, RECONCILIATION_FILE);
  const recon = JSON.parse(fs.readFileSync(reconPath, 'utf8'));
  recon.summary.rowCount.target = recon.summary.rowCount.target + 1; // forge a number
  fs.writeFileSync(reconPath, JSON.stringify(recon, null, 2));

  const res = runCli(VERIFY_CLI, [dir, '--json']);
  assert.equal(res.status, 1, 'a tampered bundle must exit 1');
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.checks.hashMatches, false);
  assert.match(out.reason, /hash mismatch/i);
});

test('a FAIL bundle is just as verifiable as a PASS bundle (verification is tamper-detection, not verdict)', () => {
  const dir = tmpdir();
  const { verdict } = reconcileAndSign(dir, { target: EX('target_broken.csv') });
  assert.equal(verdict, 'FAIL');
  const res = runCli(VERIFY_CLI, [dir, '--json']);
  assert.equal(res.status, 0, `a FAIL verdict still produces authentic, verifiable evidence:\n${res.stderr}`);
  assert.equal(JSON.parse(res.stdout).ok, true);
});

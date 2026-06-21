// keyset-rotation.test.js
// Signed evidence must stay verifiable across key rotation, forever. The engine
// computes the deterministic evidenceHash; the service WRAPS it with an Ed25519
// signature that stamps the signing key's keyId. An auditor verifies a bundle by
// selecting the matching public key from a published KEYSET (keyId -> publicKey)
// — so a bundle signed by a key that has since been rotated OUT of active use
// still verifies against the keyset.
//
// This proves (with only node:crypto + the engine — no service, no network):
//   * sign under keyA, rotate the active key to keyB, then verify BOTH an old
//     (keyA) bundle and a new (keyB) bundle against the keyset -> ok:true for both
//   * an unknown keyId yields keyTrusted:false (no provenance)
//   * a keyId present in the keyset but whose published key != the bundle's
//     embedded key is rejected (an attacker cannot re-sign under a trusted keyId)
//   * ROTATION NEVER CHANGES evidenceHash — the hash is content-only, key-blind
//   * single-key out-of-band pinning (trustedPublicKey) still works and wins
//   * the verify-evidence CLI --pubkeys flag selects by keyId end-to-end

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import {
  reconcile,
  arraySource,
  evidenceHash,
  verifyEvidenceSignature,
  ENGINE_VERSION,
  RECONCILIATION_FILE,
  SIGNATURE_FILE,
} from '../index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERIFY_CLI = path.join(__dirname, '..', 'bin', 'verify-evidence.js');

const COLS = ['id', 'name', 'balance'];
const colTypes = { id: 'NUMBER(10)', name: 'VARCHAR(40)', balance: 'NUMBER(12,2)' };
function rows(n) {
  const out = [];
  for (let i = 1; i <= n; i++) out.push({ id: String(i), name: `user_${i}`, balance: (i * 1.25).toFixed(2) });
  return out;
}

// Mirror the service's signer (apps/api/src/signing.js) byte-for-byte: sign the
// UTF-8 bytes of the canonical "sha256:<hex>" string and stamp the keyId.
function newKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, publicKey, b64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}
function signBundle(evHash, key, keyId) {
  return {
    alg: 'ed25519',
    keyId,
    publicKey: key.b64,
    evidenceHash: evHash,
    signature: crypto.sign(null, Buffer.from(evHash, 'utf8'), key.privateKey).toString('base64'),
    signedAt: new Date().toISOString(),
    engineVersion: ENGINE_VERSION,
  };
}

async function fixture() {
  const data = rows(40);
  const result = await reconcile(
    arraySource(data, COLS, 'src'),
    arraySource(data.map((x) => ({ ...x })), COLS, 'tgt'),
    { key: ['id'], colTypes, now: '2026-01-01T00:00:00.000Z' },
  );
  return { result, hash: evidenceHash(result) };
}

test('rotation: an old (keyA) bundle and a new (keyB) bundle both verify against the keyset', async () => {
  const { result, hash } = await fixture();
  const keyA = newKey();
  const keyB = newKey();

  // signed under keyA (pre-rotation) ...
  const bundleA = signBundle(hash, keyA, 'keyA');
  // ... rotate the active key to keyB; new bundles sign under keyB.
  const bundleB = signBundle(hash, keyB, 'keyB');

  // the published keyset carries BOTH (rotation only ADDS the previous public).
  const keyset = { keyA: keyA.b64, keyB: keyB.b64 };

  const rA = verifyEvidenceSignature({ reconciliation: result, signature: bundleA, trustedKeys: keyset });
  assert.equal(rA.ok, true, `old keyA bundle should verify: ${rA.reason}`);
  assert.equal(rA.checks.keyTrusted, true);
  assert.equal(rA.checks.signatureValid, true);

  const rB = verifyEvidenceSignature({ reconciliation: result, signature: bundleB, trustedKeys: keyset });
  assert.equal(rB.ok, true, `new keyB bundle should verify: ${rB.reason}`);
  assert.equal(rB.checks.keyTrusted, true);
  assert.equal(rB.checks.signatureValid, true);

  // the GET /api/signing-key response shape ({ keys: {...} }) is accepted too.
  const rShape = verifyEvidenceSignature({ reconciliation: result, signature: bundleA, trustedKeys: { alg: 'ed25519', keyId: 'keyB', publicKey: keyB.b64, keys: keyset } });
  assert.equal(rShape.ok, true, rShape.reason);
});

test('rotation: an unknown keyId is untrusted (keyTrusted:false)', async () => {
  const { result, hash } = await fixture();
  const keyA = newKey();
  const keyZ = newKey();
  const keyset = { keyA: keyA.b64 };

  // a bundle stamped with a keyId that is not in the keyset cannot establish provenance.
  const bundleZ = signBundle(hash, keyZ, 'keyZ');
  const r = verifyEvidenceSignature({ reconciliation: result, signature: bundleZ, trustedKeys: keyset });
  assert.equal(r.ok, false);
  assert.equal(r.checks.keyTrusted, false);
  assert.match(r.reason, /keyId "keyZ"/);
});

test('rotation: a trusted keyId whose published key != the bundle key is rejected', async () => {
  const { result, hash } = await fixture();
  const real = newKey();
  const impostor = newKey();
  // keyset publishes the REAL public for "keyA"; an attacker re-signs altered-but-
  // -consistent evidence with their own key, still stamping keyId "keyA".
  const keyset = { keyA: real.b64 };
  const forged = signBundle(hash, impostor, 'keyA');

  const r = verifyEvidenceSignature({ reconciliation: result, signature: forged, trustedKeys: keyset });
  assert.equal(r.ok, false);
  assert.equal(r.checks.keyTrusted, false, 'embedded key must match the published key for that keyId');
});

test('rotation NEVER changes a pre-rotation bundle’s evidenceHash (content-only, key-blind)', async () => {
  const { result, hash } = await fixture();
  const keyA = newKey();
  const bundleA = signBundle(hash, keyA, 'keyA');

  // capture the hash BEFORE rotation
  const before = evidenceHash(result);
  assert.equal(before, hash);

  // rotate: introduce keyB and re-sign the SAME content under it
  const keyB = newKey();
  const bundleB = signBundle(hash, keyB, 'keyB');

  // the hash recomputed from the (unchanged) reconciliation is identical, and the
  // verifier recomputes the same value for the old bundle regardless of the key.
  assert.equal(evidenceHash(result), before, 'evidenceHash is independent of signing keys');
  assert.equal(bundleB.evidenceHash, before, 'a new-key signature wraps the same hash');
  const keyset = { keyA: keyA.b64, keyB: keyB.b64 };
  const rA = verifyEvidenceSignature({ reconciliation: result, signature: bundleA, trustedKeys: keyset });
  assert.equal(rA.recomputedHash, before, 'pre-rotation bundle still recomputes to the same hash');
});

test('rotation: single out-of-band pinning still works and takes precedence over a keyset', async () => {
  const { result, hash } = await fixture();
  const keyA = newKey();
  const keyB = newKey();
  const bundleA = signBundle(hash, keyA, 'keyA');

  // pin the correct single key -> ok
  assert.equal(verifyEvidenceSignature({ reconciliation: result, signature: bundleA, trustedPublicKey: keyA.b64 }).ok, true);
  // pin a different single key -> keyTrusted:false
  const bad = verifyEvidenceSignature({ reconciliation: result, signature: bundleA, trustedPublicKey: keyB.b64 });
  assert.equal(bad.ok, false);
  assert.equal(bad.checks.keyTrusted, false);

  // when BOTH are supplied, the single pin wins: pin keyA while the keyset only
  // lists keyB -> still ok because the embedded key matches the pinned keyA.
  const both = verifyEvidenceSignature({ reconciliation: result, signature: bundleA, trustedPublicKey: keyA.b64, trustedKeys: { keyB: keyB.b64 } });
  assert.equal(both.ok, true, both.reason);
});

test('rotation: verify-evidence CLI --pubkeys selects the key by keyId end-to-end', async () => {
  const { result, hash } = await fixture();
  const keyA = newKey();
  const keyB = newKey();
  const keyset = { keyA: keyA.b64, keyB: keyB.b64 };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'map-keyset-cli-'));
  const keysetPath = path.join(tmp, 'keyset.json');
  fs.writeFileSync(keysetPath, JSON.stringify({ alg: 'ed25519', keyId: 'keyB', publicKey: keyB.b64, keys: keyset }, null, 2));

  const writeBundle = (dir, signature) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, RECONCILIATION_FILE), JSON.stringify(result, null, 2));
    fs.writeFileSync(path.join(dir, SIGNATURE_FILE), JSON.stringify(signature, null, 2));
    return dir;
  };
  const run = (dir, extra = []) => spawnSync(process.execPath, [VERIFY_CLI, dir, '--pubkeys', keysetPath, ...extra], { encoding: 'utf8', env: { ...process.env, NODE_PATH: '' } });

  // OLD (keyA) bundle -> VALID via the keyset
  const dirOld = writeBundle(path.join(tmp, 'old'), signBundle(hash, keyA, 'keyA'));
  const old = run(dirOld, ['--json']);
  assert.equal(old.status, 0, `old bundle should pass:\n${old.stderr}${old.stdout}`);
  assert.equal(JSON.parse(old.stdout).checks.keyTrusted, true);

  // NEW (keyB) bundle -> VALID via the keyset
  const dirNew = writeBundle(path.join(tmp, 'new'), signBundle(hash, keyB, 'keyB'));
  const fresh = run(dirNew, ['--json']);
  assert.equal(fresh.status, 0, `new bundle should pass:\n${fresh.stderr}${fresh.stdout}`);
  assert.equal(JSON.parse(fresh.stdout).checks.keyTrusted, true);

  // UNKNOWN keyId -> exit 1, keyTrusted:false
  const keyZ = newKey();
  const dirUnknown = writeBundle(path.join(tmp, 'unknown'), signBundle(hash, keyZ, 'keyZ'));
  const unknown = run(dirUnknown, ['--json']);
  assert.equal(unknown.status, 1, 'unknown keyId must fail');
  assert.equal(JSON.parse(unknown.stdout).checks.keyTrusted, false);

  // human-readable success mentions the selected keyId
  const human = run(dirOld);
  assert.match(human.stdout, /keyset, keyId=keyA/);

  fs.rmSync(tmp, { recursive: true, force: true });
});

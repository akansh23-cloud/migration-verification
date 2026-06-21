// signing-keyset.test.js
// Service side of forever-verifiable evidence: signing.js generalized from a
// single key to a KEYSET. The ACTIVE key signs new bundles and stamps its
// keyId; getPublicKeyInfo() publishes the active public key AND the full keyset
// (keyId -> publicKey) so an auditor can verify ANY historical bundle — across
// rotations — offline, by the bundle's stamped keyId. No private key is ever
// exposed.
//
// Env (active=keyB, with keyA published as a previous key) is set BEFORE the
// dynamic import of signing.js, because config.js reads it eagerly at module
// load. node:test isolates this file in its own process. The engine's verify is
// imported by relative path so this test needs no workspace install.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  evidenceHash,
  verifyEvidenceSignature,
  publicKeyFromString,
} from '../../../packages/verification-engine/index.js';

// --- build a keyset BEFORE importing signing.js -----------------------------
function newKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return {
    privateKey,
    publicKey,
    pkcs8: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    spki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  };
}
const KEY_A = newKey(); // a previously-active key (rotated out)
const KEY_B = newKey(); // the current active key

process.env.MAP_SIGNING_KEY = KEY_B.pkcs8;
process.env.MAP_SIGNING_KEY_ID = 'keyB';
// Publish keyA's public; include a GARBAGE value for keyB to prove the ACTIVE
// key's real public is authoritative for its own keyId (active overrides config).
process.env.MAP_SIGNING_PUBLIC_KEYSET = JSON.stringify({ keyA: KEY_A.spki, keyB: 'GARBAGE-should-be-overridden' });

// Dynamic import so config.js evaluates AFTER the env above is set.
const signingP = import('../src/signing.js');

function evHashOf(obj) { return evidenceHash(obj); }
function signWith(key, keyId, evHash) {
  return {
    alg: 'ed25519',
    keyId,
    publicKey: key.spki,
    evidenceHash: evHash,
    signature: crypto.sign(null, Buffer.from(evHash, 'utf8'), key.privateKey).toString('base64'),
    signedAt: new Date().toISOString(),
  };
}
const RECON = { verdict: 'PASS', summary: { rowCount: { source: 3, target: 3 } } };

test('getPublicKeyInfo exposes the ACTIVE key + the full published keyset', async () => {
  const { getPublicKeyInfo } = await signingP;
  const info = getPublicKeyInfo();
  assert.equal(info.alg, 'ed25519');
  assert.equal(info.keyId, 'keyB');
  assert.equal(info.publicKey, KEY_B.spki, 'active publicKey is keyB');
  assert.ok(info.keys && typeof info.keys === 'object', 'keyset present');
  assert.equal(info.keys.keyA, KEY_A.spki, 'previous key published');
  assert.equal(info.keys.keyB, KEY_B.spki, 'active key published (authoritative over config GARBAGE)');
  assert.equal(info.keys[info.keyId], info.publicKey, 'active key is in the keyset under its keyId');
});

test('getPublishedKeyset merges previous publics with the active key (active wins its keyId)', async () => {
  const { getPublishedKeyset } = await signingP;
  const keyset = getPublishedKeyset();
  assert.deepEqual(Object.keys(keyset).sort(), ['keyA', 'keyB']);
  assert.equal(keyset.keyB, KEY_B.spki, 'active overrides the configured GARBAGE for its own keyId');
  assert.equal(keyset.keyA, KEY_A.spki);
});

test('the published keyset verifies BOTH a live active-key bundle and a rotated-out keyA bundle', async () => {
  const { signEvidenceHash, getPublicKeyInfo } = await signingP;
  const hash = evHashOf(RECON);
  const keyset = getPublicKeyInfo(); // pass the whole response shape ({ keys: {...} })

  // (a) the live service signs under the ACTIVE key (keyB) ...
  const liveSig = signEvidenceHash(hash);
  assert.equal(liveSig.keyId, 'keyB');
  assert.equal(liveSig.publicKey, KEY_B.spki);
  const rLive = verifyEvidenceSignature({ reconciliation: RECON, signature: liveSig, trustedKeys: keyset });
  assert.equal(rLive.ok, true, `live keyB bundle should verify: ${rLive.reason}`);
  assert.equal(rLive.checks.keyTrusted, true);

  // (b) ... and an OLD bundle signed by the rotated-out keyA still verifies
  // against the same published keyset, selected by its stamped keyId.
  const oldSig = signWith(KEY_A, 'keyA', hash);
  const rOld = verifyEvidenceSignature({ reconciliation: RECON, signature: oldSig, trustedKeys: keyset });
  assert.equal(rOld.ok, true, `rotated-out keyA bundle should verify: ${rOld.reason}`);
  assert.equal(rOld.checks.keyTrusted, true);
});

test('an unknown keyId is untrusted against the published keyset', async () => {
  const { getPublicKeyInfo } = await signingP;
  const hash = evHashOf(RECON);
  const stranger = newKey();
  const sig = signWith(stranger, 'keyC', hash);
  const r = verifyEvidenceSignature({ reconciliation: RECON, signature: sig, trustedKeys: getPublicKeyInfo() });
  assert.equal(r.ok, false);
  assert.equal(r.checks.keyTrusted, false);
});

test('the published material never contains a private key', async () => {
  const { getPublicKeyInfo, getPublishedKeyset } = await signingP;
  const info = getPublicKeyInfo();
  const blob = JSON.stringify(info);
  assert.ok(!/PRIVATE/i.test(blob), 'no PRIVATE KEY material in the published response');

  for (const [keyId, pub] of Object.entries(getPublishedKeyset())) {
    // each published value is a usable PUBLIC key ...
    assert.ok(publicKeyFromString(pub), `keyset[${keyId}] is a valid public key`);
    // ... and cannot be loaded as a private key.
    assert.throws(() => crypto.createPrivateKey({ key: Buffer.from(pub, 'base64'), format: 'der', type: 'pkcs8' }),
      `keyset[${keyId}] must not be usable as a private key`);
  }
});

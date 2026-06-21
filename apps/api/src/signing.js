// signing.js
// Service-side Ed25519 signing of evidence bundles. The engine computes the
// deterministic canonical evidenceHash; this WRAPS that hash with a signature
// so an auditor can confirm provenance offline (see the engine's signature.js +
// verify-evidence CLI). Nothing here changes a hash, count, verdict, or the
// evidence content — it only produces a detached signature over the hash.
//
// Key handling mirrors crypto.js (the connection-secret KEK): MAP_SIGNING_KEY
// (base64 PKCS8 DER) if set, else a key generated once and persisted to
// <artifacts>/signing.key (mode 0600) for laptop use. The private key never
// leaves the server and is never written into a bundle — only the PUBLIC key,
// the signature, and the signed hash travel in signature.json.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ARTIFACTS_ROOT, SIGNING_KEY, SIGNING_KEY_ID, SIGNING_PUBLIC_KEYSET } from './config.js';

export const SIGNATURE_ALG = 'ed25519';

let cached = null; // { privateKey, publicKey, publicKeyB64, keyId }
export function _resetSigningKeyCache() { cached = null; } // tests

function keyPairFromPkcs8B64(b64) {
  const der = Buffer.from(b64, 'base64');
  const privateKey = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const publicKey = crypto.createPublicKey(privateKey);
  return { privateKey, publicKey };
}

function loadOrCreateKeyPair() {
  if (cached) return cached;
  let privateKey, publicKey;

  if (SIGNING_KEY) {
    ({ privateKey, publicKey } = keyPairFromPkcs8B64(SIGNING_KEY));
  } else {
    const keyPath = path.join(ARTIFACTS_ROOT, 'signing.key');
    if (fs.existsSync(keyPath)) {
      ({ privateKey, publicKey } = keyPairFromPkcs8B64(fs.readFileSync(keyPath, 'utf8').trim()));
    } else {
      const pair = crypto.generateKeyPairSync('ed25519');
      privateKey = pair.privateKey;
      publicKey = pair.publicKey;
      const b64 = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
      fs.mkdirSync(ARTIFACTS_ROOT, { recursive: true });
      fs.writeFileSync(keyPath, b64, { mode: 0o600 });
    }
  }

  const publicKeyB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  cached = { privateKey, publicKey, publicKeyB64, keyId: SIGNING_KEY_ID };
  return cached;
}

// The published registry of PUBLIC keys, keyed by keyId — what an auditor needs
// to verify ANY historical bundle across rotations. It is the configured keyset
// (previous keys' publics, supplied from a secrets manager) with the ACTIVE
// key's own public ALWAYS merged in and authoritative for its own keyId, so the
// current key is always verifiable and rotation only ADDS entries. This is
// PUBLIC material only — no private key is ever included or exposed.
export function getPublishedKeyset() {
  const { publicKeyB64, keyId } = loadOrCreateKeyPair();
  return { ...SIGNING_PUBLIC_KEYSET, [keyId]: publicKeyB64 };
}

// The public verification material an auditor can pin out-of-band. `keyId` +
// `publicKey` are the ACTIVE key (what new bundles are signed with); `keys` is
// the full published keyset (keyId -> publicKey) so an auditor can verify any
// historical bundle by its stamped keyId.
export function getPublicKeyInfo() {
  const { publicKeyB64, keyId } = loadOrCreateKeyPair();
  return { alg: SIGNATURE_ALG, keyId, publicKey: publicKeyB64, keys: getPublishedKeyset() };
}

/**
 * Sign an evidence hash. Returns the signature.json payload the bundle carries.
 * @param {string} evidenceHash   the engine's canonical "sha256:<hex>" string
 * @param {object} [opts]         { engineVersion }
 */
export function signEvidenceHash(evidenceHash, opts = {}) {
  if (typeof evidenceHash !== 'string' || !evidenceHash) {
    throw new Error('signEvidenceHash requires the evidence hash string.');
  }
  const { privateKey, publicKeyB64, keyId } = loadOrCreateKeyPair();
  const signature = crypto.sign(null, Buffer.from(evidenceHash, 'utf8'), privateKey).toString('base64');
  return {
    alg: SIGNATURE_ALG,
    keyId,
    publicKey: publicKeyB64,
    evidenceHash,
    signature,
    signedAt: new Date().toISOString(),
    ...(opts.engineVersion ? { engineVersion: opts.engineVersion } : {}),
  };
}

// Sign an ARBITRARY message string with the SAME Ed25519 keyset used for
// evidence (F2). Returns the detached signature + the keyId/publicKey a recipient
// needs to verify it against the published keyset (GET /api/signing-key). Used by
// the outbound event bus to sign webhook payloads; it never touches a hash,
// count, verdict, or evidence object.
export function signMessage(message) {
  if (typeof message !== 'string') throw new Error('signMessage requires a string message.');
  const { privateKey, publicKeyB64, keyId } = loadOrCreateKeyPair();
  const signature = crypto.sign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64');
  return { alg: SIGNATURE_ALG, keyId, publicKey: publicKeyB64, signature };
}

// Verify a detached Ed25519 signature over `message` with a base64 SPKI public
// key (what a recipient does with the keyset's publicKey for the stamped keyId).
export function verifyMessageSignature(message, signatureB64, publicKeyB64) {
  try {
    const pub = crypto.createPublicKey({ key: Buffer.from(publicKeyB64, 'base64'), format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(message, 'utf8'), pub, Buffer.from(signatureB64, 'base64'));
  } catch {
    return false;
  }
}

// signature.js
// Offline verification of a signed evidence bundle. This is the AUDITOR side of
// the compliance story: given a bundle (reconciliation.json + signature.json) it
// independently (a) recomputes the canonical evidence hash with the SAME engine
// function that produced it and (b) verifies the Ed25519 signature over that
// hash. No service, no network, no database, no secret — only the public key.
//
// The engine SIGNS nothing (signing needs a private key and lives in the
// service); it only computes the deterministic hash and verifies signatures.
// Keeping verification here means the auditor's recompute is byte-identical to
// the engine's original computation — there is exactly one canonical hash.
//
// signature.json schema (produced by the service, checked here):
//   {
//     "alg": "ed25519",
//     "keyId": "…",
//     "publicKey": "<base64 SPKI DER>",
//     "evidenceHash": "sha256:<hex>",   // the value that was signed
//     "signature": "<base64>",
//     "signedAt": "<ISO-8601>",
//     "engineVersion": "…"
//   }

import crypto from 'node:crypto';
import { evidenceHash } from './evidence.js';

export const SIGNATURE_FILE = 'signature.json';
export const RECONCILIATION_FILE = 'reconciliation.json';

// Normalise a public key given as base64 SPKI DER (the wire format the service
// emits) or as a PEM string, into a node KeyObject. Returns null if unusable.
export function publicKeyFromString(pub) {
  if (!pub || typeof pub !== 'string') return null;
  try {
    if (pub.includes('BEGIN PUBLIC KEY')) {
      return crypto.createPublicKey(pub);
    }
    return crypto.createPublicKey({ key: Buffer.from(pub, 'base64'), format: 'der', type: 'spki' });
  } catch {
    return null;
  }
}

/**
 * Verify a signed evidence bundle.
 *
 * @param {object}   args
 * @param {object}   args.reconciliation        parsed reconciliation.json (the authoritative result)
 * @param {object}   args.signature             parsed signature.json
 * @param {string}  [args.trustedPublicKey]     OPTIONAL out-of-band public key (base64 SPKI DER or PEM)
 *                                               to pin against; if given, the bundle's embedded key MUST match it.
 * @param {object}  [args.trustedKeys]          OPTIONAL trusted KEYSET for verifying across key rotation:
 *                                               a map { keyId -> publicKey } (or the GET /api/signing-key
 *                                               response shape { keys: { keyId -> publicKey } }). The key is
 *                                               selected by the bundle's signature.keyId; an unknown keyId
 *                                               yields keyTrusted:false. Ignored if trustedPublicKey is given.
 * @returns {{ ok:boolean, reason:string|null, recomputedHash:string, signedHash:string|null,
 *            checks:{ hasSignature:boolean, hashMatches:boolean, signatureValid:boolean, keyTrusted:boolean } }}
 */
export function verifyEvidenceSignature({ reconciliation, signature, trustedPublicKey = null, trustedKeys = null } = {}) {
  const checks = { hasSignature: false, hashMatches: false, signatureValid: false, keyTrusted: true };

  // 1) Recompute the canonical hash from the reconciliation result itself. This
  // is what detects any tampering with the evidence content.
  let recomputedHash;
  try {
    recomputedHash = evidenceHash(reconciliation);
  } catch (e) {
    return { ok: false, reason: 'Could not recompute evidence hash from reconciliation.json: ' + (e?.message || e), recomputedHash: null, signedHash: null, checks };
  }

  if (!signature || typeof signature !== 'object') {
    return { ok: false, reason: 'No signature.json present.', recomputedHash, signedHash: null, checks };
  }
  checks.hasSignature = true;

  const signedHash = signature.evidenceHash || null;
  const alg = String(signature.alg || '').toLowerCase();
  if (alg !== 'ed25519') {
    return { ok: false, reason: `Unsupported signature alg "${signature.alg}" (expected ed25519).`, recomputedHash, signedHash, checks };
  }

  // 2) The hash that was signed must equal the hash we just recomputed.
  checks.hashMatches = !!signedHash && signedHash === recomputedHash;
  if (!checks.hashMatches) {
    return {
      ok: false,
      reason: `Evidence hash mismatch — the bundle was altered after signing. recomputed=${recomputedHash} signed=${signedHash}`,
      recomputedHash, signedHash, checks,
    };
  }

  // 3) Trust gate. The auditor can establish provenance two ways (without a
  // pinned key we still verify internal consistency, but cannot vouch for it):
  //   a) a single out-of-band public key (trustedPublicKey), or
  //   b) a trusted KEYSET (trustedKeys) — select the key by the bundle's stamped
  //      keyId, so a bundle signed by ANY published (incl. rotated-out) key still
  //      verifies. An unknown keyId is untrusted.
  // Either way the embedded key must then match the resolved trusted key, so an
  // attacker re-signing altered evidence with their own key cannot pass.
  let pinnedKey = trustedPublicKey;
  if (!pinnedKey && trustedKeys) {
    const keyset = normalizeKeyset(trustedKeys);
    const keyId = signature.keyId;
    const resolved = keyId != null ? keyset[keyId] : undefined;
    if (!resolved) {
      checks.keyTrusted = false;
      return {
        ok: false,
        reason: `No trusted public key for keyId "${keyId ?? '(none)'}" in the keyset — cannot establish provenance.`,
        recomputedHash, signedHash, checks,
      };
    }
    pinnedKey = resolved;
  }
  if (pinnedKey) {
    const a = canonicalKeyBytes(signature.publicKey);
    const b = canonicalKeyBytes(pinnedKey);
    checks.keyTrusted = !!a && !!b && a === b;
    if (!checks.keyTrusted) {
      return { ok: false, reason: 'Bundle public key does not match the trusted (pinned) public key.', recomputedHash, signedHash, checks };
    }
  }

  // 4) Verify the Ed25519 signature over the (now-confirmed) hash bytes.
  const pub = publicKeyFromString(signature.publicKey);
  if (!pub) {
    return { ok: false, reason: 'signature.json has no usable publicKey.', recomputedHash, signedHash, checks };
  }
  let sigBuf;
  try { sigBuf = Buffer.from(String(signature.signature || ''), 'base64'); }
  catch { sigBuf = Buffer.alloc(0); }
  try {
    checks.signatureValid = crypto.verify(null, Buffer.from(signedHash, 'utf8'), pub, sigBuf);
  } catch {
    checks.signatureValid = false;
  }
  if (!checks.signatureValid) {
    return { ok: false, reason: 'Ed25519 signature is invalid for this hash + public key.', recomputedHash, signedHash, checks };
  }

  return { ok: true, reason: null, recomputedHash, signedHash, checks };
}

// Reduce a key (PEM or base64 DER) to a stable comparison string (its raw DER).
function canonicalKeyBytes(pub) {
  const k = publicKeyFromString(pub);
  if (!k) return null;
  try { return k.export({ type: 'spki', format: 'der' }).toString('base64'); }
  catch { return null; }
}

// Accept a trusted keyset as a plain { keyId -> publicKey } map, or the full
// GET /api/signing-key response shape { keys: { keyId -> publicKey }, ... }.
// Returns a { keyId -> publicKeyString } object (empty if unusable).
function normalizeKeyset(trustedKeys) {
  if (!trustedKeys || typeof trustedKeys !== 'object') return {};
  const map = trustedKeys.keys && typeof trustedKeys.keys === 'object' ? trustedKeys.keys : trustedKeys;
  const out = {};
  for (const [keyId, pub] of Object.entries(map)) {
    if (typeof pub === 'string' && pub) out[keyId] = pub;
  }
  return out;
}

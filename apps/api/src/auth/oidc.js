// auth/oidc.js
// OIDC sign-in: verify an IdP-issued ID token (a signed JWT) and map its claims
// to a principal. Dependency-free — JWT verification is done with node:crypto,
// so there is no new package and the exact verification is auditable here.
//
// Supported signature algorithms:
//   RS256 — asymmetric. The IdP signs with its private key; we verify with the
//           configured PEM public key (the JWKS key, supplied out of band in the
//           identity-provider config). This is the production path.
//   HS256 — symmetric (shared secret). Useful for self-issued tokens and tests.
//
// We validate: signature, `iss` (issuer), `aud` (audience), and `exp`/`nbf`
// (with a small clock-skew tolerance). A token that fails any check is rejected
// — never downgraded to a softer one. None of this touches the verification
// engine; it only decides *who* is calling.

import crypto from 'node:crypto';
import { AUTH_CLOCK_SKEW_SECONDS } from '../config.js';

export class AuthError extends Error {
  constructor(message) { super(message); this.name = 'AuthError'; }
}

function b64urlToBuf(s) {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}
function b64urlToJson(s) {
  try { return JSON.parse(b64urlToBuf(s).toString('utf8')); }
  catch { throw new AuthError('Malformed JWT segment.'); }
}

const ALG_TO_HASH = { RS256: 'RSA-SHA256', HS256: 'sha256' };

// Verify the signature of a `${header}.${payload}` signing input.
function verifySignature(alg, signingInput, signatureB64url, key) {
  const sig = b64urlToBuf(signatureB64url);
  if (alg === 'HS256') {
    if (!key) throw new AuthError('HS256 requires a shared secret.');
    const expected = crypto.createHmac('sha256', key).update(signingInput).digest();
    // constant-time compare; lengths must match first
    return sig.length === expected.length && crypto.timingSafeEqual(sig, expected);
  }
  if (alg === 'RS256') {
    if (!key) throw new AuthError('RS256 requires a public key.');
    const v = crypto.createVerify('RSA-SHA256');
    v.update(signingInput);
    v.end();
    try { return v.verify(key, sig); } catch { return false; }
  }
  throw new AuthError(`Unsupported JWT alg: ${alg}`);
}

/**
 * Verify an OIDC ID token against a provider config.
 *
 * @param {string} idToken                compact JWS (header.payload.signature)
 * @param {object} cfg
 * @param {string} cfg.issuer             expected `iss`
 * @param {string|string[]} cfg.audience  expected `aud` (one of, if array)
 * @param {string} [cfg.alg]              'RS256' (default) or 'HS256'
 * @param {string} [cfg.publicKey]        PEM public key (RS256)
 * @param {string} [cfg.secret]           shared secret (HS256)
 * @param {number} [nowMs]                injectable clock for tests
 * @returns {{ subject, email, name, claims }}
 */
export function verifyOidcIdToken(idToken, cfg = {}, nowMs = Date.now()) {
  if (typeof idToken !== 'string' || idToken.split('.').length !== 3) {
    throw new AuthError('ID token must be a compact JWT.');
  }
  const [h, p, s] = idToken.split('.');
  const header = b64urlToJson(h);
  const payload = b64urlToJson(p);

  const expectedAlg = (cfg.alg || 'RS256').toUpperCase();
  if (!ALG_TO_HASH[expectedAlg]) throw new AuthError(`Unsupported configured alg: ${expectedAlg}`);
  // Pin the algorithm to the configuration: never let the token's own header
  // pick a weaker scheme (the classic "alg":"none" / alg-confusion attack).
  if ((header.alg || '').toUpperCase() !== expectedAlg) {
    throw new AuthError(`Token alg "${header.alg}" does not match configured "${expectedAlg}".`);
  }

  const key = expectedAlg === 'HS256' ? cfg.secret : cfg.publicKey;
  if (!verifySignature(expectedAlg, `${h}.${p}`, s, key)) {
    throw new AuthError('ID token signature is invalid.');
  }

  // issuer
  if (!cfg.issuer || payload.iss !== cfg.issuer) {
    throw new AuthError('ID token issuer mismatch.');
  }
  // audience (string or array; cfg.audience may also be an array of accepted)
  const accepted = Array.isArray(cfg.audience) ? cfg.audience : [cfg.audience];
  const presented = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!cfg.audience || !presented.some((a) => accepted.includes(a))) {
    throw new AuthError('ID token audience mismatch.');
  }
  // expiry / not-before with skew
  const now = Math.floor(nowMs / 1000);
  const skew = AUTH_CLOCK_SKEW_SECONDS;
  if (typeof payload.exp === 'number' && now > payload.exp + skew) {
    throw new AuthError('ID token has expired.');
  }
  if (typeof payload.nbf === 'number' && now + skew < payload.nbf) {
    throw new AuthError('ID token is not yet valid.');
  }
  if (!payload.sub) throw new AuthError('ID token has no subject (sub).');

  return {
    subject: String(payload.sub),
    email: payload.email ? String(payload.email) : null,
    name: payload.name ? String(payload.name) : (payload.preferred_username ? String(payload.preferred_username) : null),
    claims: payload,
  };
}

// --- test/helper: mint an HS256 ID token (NEVER used on the request path) ----
// Exposed so the test suite (and local tooling) can produce a valid token
// without standing up an IdP. Production tokens come from the real provider.
export function _signOidcIdTokenHS256(payload, secret) {
  const enc = (obj) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url');
  const head = enc({ alg: 'HS256', typ: 'JWT' });
  const body = enc(payload);
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

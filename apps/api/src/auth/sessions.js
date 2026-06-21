// auth/sessions.js
// Session + token management. After an IdP assertion is verified, we mint a
// bearer token for the API. The token is BOTH:
//   - signed: an HMAC over the server secret binds the token to this server, so
//     a tampered/forged token is rejected without a DB hit; and
//   - server-side: it maps to a `sessions` row, so a token can be revoked
//     (logout) or expired before its signature would otherwise lapse.
//
// Token format (compact, opaque to clients): `<sessionId>.<random>.<sig>` where
// sig = base64url(HMAC-SHA256(secret, `${sessionId}.${random}`)). We persist
// only sha256(`${sessionId}.${random}`) as token_hash — never the raw token —
// so a DB leak does not yield usable tokens.

import crypto from 'node:crypto';
import { AUTH_SECRET, AUTH_SESSION_TTL_SECONDS } from '../config.js';
import { AuthError } from './oidc.js';

// Resolve the signing secret. With MAP_AUTH_SECRET set we use it; if auth was
// forced on without one (MAP_AUTH_REQUIRED=true), we fall back to a process-
// ephemeral secret so tokens are still unforgeable within this process.
let _ephemeralSecret = null;
export function authSecret() {
  if (AUTH_SECRET) return AUTH_SECRET;
  if (!_ephemeralSecret) _ephemeralSecret = crypto.randomBytes(32).toString('base64');
  return _ephemeralSecret;
}
export function _resetEphemeralSecret() { _ephemeralSecret = null; } // tests

function hmac(input) {
  return crypto.createHmac('sha256', authSecret()).update(input).digest('base64url');
}
function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

// Build a session id + token string + its stored hash in one step. The caller
// persists a session row under the returned sessionId with tokenHash, and hands
// the raw token to the client.
export function mintToken() {
  const sessionId = 'sess_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const random = crypto.randomBytes(24).toString('base64url');
  const body = `${sessionId}.${random}`;
  const sig = hmac(body);
  return { sessionId, token: `${body}.${sig}`, tokenHash: sha256(body) };
}

// Parse + signature-check a presented token. Returns { sessionId, tokenHash }
// or throws AuthError. Does NOT consult the DB — the caller looks the session
// up by tokenHash (so revocation/expiry are enforced there).
export function parseToken(token) {
  if (typeof token !== 'string') throw new AuthError('Missing token.');
  const parts = token.split('.');
  if (parts.length !== 3) throw new AuthError('Malformed token.');
  const [sessionId, random, sig] = parts;
  const body = `${sessionId}.${random}`;
  const expected = hmac(body);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new AuthError('Bad token signature.');
  }
  return { sessionId, tokenHash: sha256(body) };
}

// Extract a bearer token from an Authorization header value.
export function bearerFromHeader(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') return null;
  const m = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  return m ? m[1].trim() : null;
}

export function sessionTtlSeconds() { return AUTH_SESSION_TTL_SECONDS; }

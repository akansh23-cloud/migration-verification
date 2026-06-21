// apikeys.js
// Scoped, revocable API keys for non-interactive callers (CI pipelines, SCIM
// provisioning). A key is a workspace-bound bearer credential that authorizes by
// an EXPLICIT scope set (a subset of the RBAC permissions), never by a role.
//
// Like session tokens, the raw key travels to the client exactly once at
// creation; only a sha256 of it is persisted, so a database leak yields no
// usable key. The distinct `mapk_` prefix lets the auth middleware tell an API
// key apart from a signed session token (which has a different shape) before it
// tries to parse either. There is no HMAC scheme here — a key is opaque random
// bytes, validated solely by hash lookup + the revoked_at / scope checks.

import crypto from 'node:crypto';

export const API_KEY_PREFIX = 'mapk_';

// sha256 hex of the raw key string (what we store + look up by).
export function hashApiKey(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

// Mint a fresh key. Returns the raw token (shown once), its stored hash, and a
// short display prefix (safe to persist + show in listings).
export function generateApiKey() {
  const secret = crypto.randomBytes(30).toString('base64url');
  const token = API_KEY_PREFIX + secret;
  return {
    token,
    keyHash: hashApiKey(token),
    prefix: token.slice(0, API_KEY_PREFIX.length + 6),
  };
}

// Does this Authorization bearer value look like an API key (vs a session token)?
export function looksLikeApiKey(token) {
  return typeof token === 'string' && token.startsWith(API_KEY_PREFIX);
}

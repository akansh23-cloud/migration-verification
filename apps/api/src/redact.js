// redact.js
// The product handles connection configs that, for live warehouses, contain
// credentials. Those must NEVER leave the server in an API response. This is a
// hard requirement (and a test): a stored Snowflake password is invisible to
// every endpoint.
//
// Strategy: deep-clone the config and replace any value under a secret-looking
// key with a fixed marker. The key list is explicit (not a broad "*key*"
// match, which would clobber legitimate fields like keyColumns).

export const REDACTED = '***REDACTED***';

const SECRET_KEYS = new Set([
  'password', 'passwd', 'pwd',
  'token', 'accesstoken', 'access_token', 'refreshtoken', 'refresh_token',
  'secret', 'secretkey', 'secret_key', 'clientsecret', 'client_secret',
  'privatekey', 'private_key', 'privatekeypath', 'private_key_path',
  'passphrase', 'credential', 'credentials',
  'auth', 'authorization', 'apikey', 'api_key',
  'accesskeyid', 'access_key_id', 'secretaccesskey', 'secret_access_key',
  'sessiontoken', 'session_token', 'oauthtoken', 'oauth_token',
]);

function isSecretKey(key) {
  return SECRET_KEYS.has(String(key).toLowerCase());
}

// Recursively redact secret values in a plain object/array.
export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSecretKey(k) ? REDACTED : redact(v);
    }
    return out;
  }
  return value;
}

// Redact a connection config and add a boolean flag indicating credentials were
// present (useful for the UI without revealing anything).
export function redactConfig(config) {
  if (!config || typeof config !== 'object') return config;
  const hadSecret = Object.keys(config).some(isSecretKey);
  const cleaned = redact(config);
  if (hadSecret) cleaned.hasCredentials = true;
  return cleaned;
}

export { isSecretKey };

// Split a connection config into its public (clear) projection and its secret
// values, RECURSIVELY. A secret-looking key at ANY depth — not just the top
// level — is extracted into the secret tree (which the store encrypts at rest)
// and replaced with the redaction marker in the public tree. This closes a leak
// where a credential nested under a non-secret key (e.g. { options: { token } })
// was previously kept verbatim in the public JSON: hidden only in DISPLAY by
// the recursive redactor, but stored in the clear on disk.
//
// The public and secret trees mirror the input's shape, so a deep merge
// (deepMergeSecrets, below) reconstitutes the exact original config server-side.
// Returns the dotted secret-key PATHS too, for hasCredentials + diagnostics.
export function splitSecrets(config) {
  const secretKeys = [];

  function walk(value, prefix) {
    if (Array.isArray(value)) {
      const pub = [];
      const sec = [];
      let hasSecret = false;
      value.forEach((v, i) => {
        const r = walk(v, prefix ? `${prefix}.${i}` : String(i));
        pub[i] = r.pub;
        sec[i] = r.sec;
        if (r.hasSecret) hasSecret = true;
      });
      return { pub, sec: hasSecret ? sec : undefined, hasSecret };
    }
    if (value && typeof value === 'object') {
      const pub = {};
      const sec = {};
      let hasSecret = false;
      for (const [k, v] of Object.entries(value)) {
        const path = prefix ? `${prefix}.${k}` : k;
        if (isSecretKey(k)) {
          // A secret key extracts its WHOLE subtree (scalar or object) into the
          // secret tree and leaves a redaction marker in its place.
          secretKeys.push(path);
          sec[k] = v;
          pub[k] = REDACTED;
          hasSecret = true;
        } else {
          const r = walk(v, path);
          pub[k] = r.pub;
          if (r.hasSecret) { sec[k] = r.sec; hasSecret = true; }
        }
      }
      return { pub, sec, hasSecret };
    }
    return { pub: value, sec: undefined, hasSecret: false };
  }

  const { pub, sec, hasSecret } = walk(config || {}, '');
  return {
    publicConfig: pub,
    secretConfig: hasSecret ? sec : {},
    secretKeys,
  };
}

// Reconstitute a full connection config from its public projection (carrying
// REDACTED markers) and its decrypted secret tree. The secret value at any path
// overrides the public placeholder; structure is preserved at every depth. This
// is the inverse of splitSecrets and runs SERVER-SIDE ONLY (it yields plaintext
// credentials), never in anything returned to a client.
export function deepMergeSecrets(pub, secrets) {
  if (secrets === undefined || secrets === null) return pub;
  if (Array.isArray(pub) && Array.isArray(secrets)) {
    return pub.map((v, i) => (secrets[i] !== undefined ? deepMergeSecrets(v, secrets[i]) : v));
  }
  if (pub && typeof pub === 'object' && !Array.isArray(pub) &&
      secrets && typeof secrets === 'object' && !Array.isArray(secrets)) {
    const out = { ...pub };
    for (const [k, v] of Object.entries(secrets)) {
      out[k] = k in out ? deepMergeSecrets(out[k], v) : v;
    }
    return out;
  }
  // Secret leaf (or shape mismatch): the secret value wins over the placeholder.
  return secrets;
}

// config.js
// Central paths + knobs for the API. Everything resolves off the monorepo root
// so the server behaves the same whether started from repo root or apps/api.
// All of it is overridable by env for deployment, with laptop-friendly defaults.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeSignoffRoles } from './cutover.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// apps/api/src -> apps/api -> apps -> <repo root>
export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

// Where table-pair file paths are resolved from (absolute paths pass through).
export const DATA_ROOT = process.env.MAP_DATA_ROOT
  ? path.resolve(process.env.MAP_DATA_ROOT)
  : REPO_ROOT;

// Evidence artifacts + the metadata DB live here (gitignored).
export const ARTIFACTS_ROOT = process.env.MAP_ARTIFACTS_DIR
  ? path.resolve(process.env.MAP_ARTIFACTS_DIR)
  : path.join(REPO_ROOT, 'artifacts');

export const RUNS_DIR = path.join(ARTIFACTS_ROOT, 'runs');

export const DB_PATH = process.env.MAP_DB_PATH
  ? path.resolve(process.env.MAP_DB_PATH)
  : path.join(ARTIFACTS_ROOT, 'metadata.sqlite');

export const PORT = Number(process.env.PORT || 4000);

// --- HTTP hardening (CORS + security headers) ---
// CORS is permissive by default so the Vite dev server and the demo keep working
// out of the box. In production set MAP_CORS_ORIGINS to a comma-separated
// allow-list of exact origins (e.g. "https://app.example.com,https://admin.example.com");
// only those origins get an Access-Control-Allow-Origin header (others are
// omitted, so a browser blocks the cross-origin call). The literal "*" keeps the
// open behaviour explicitly. An empty/unset value means open (dev default).
const _corsRaw = (process.env.MAP_CORS_ORIGINS || '').trim();
export const CORS_ALLOW_ALL = _corsRaw === '' || _corsRaw === '*';
export const CORS_ORIGINS = CORS_ALLOW_ALL
  ? []
  : Object.freeze(_corsRaw.split(',').map((s) => s.trim()).filter(Boolean));
// Emit Strict-Transport-Security. Turn ON only when the service is reached over
// HTTPS (i.e. behind a TLS-terminating LB). Default OFF so a plain-HTTP laptop
// run does not send an HSTS policy a browser would then enforce.
export const HSTS_ENABLED = process.env.MAP_HSTS === 'true';
export const HSTS_MAX_AGE = Number(process.env.MAP_HSTS_MAX_AGE || 63072000); // 2y

// --- metadata database (swappable driver) ---
// 'sqlite' (default) uses Node's built-in node:sqlite — zero dependencies, the
// laptop dev default. 'postgres' uses node-postgres (`pg`) for production. The
// store contract is identical across both; only the driver changes. (The store
// is async because Postgres has no synchronous client.)
export const DB_DRIVER = (process.env.MAP_DB_DRIVER || 'sqlite').toLowerCase();

// Postgres connection. A single MAP_DATABASE_URL/DATABASE_URL wins; otherwise
// discrete fields are assembled. ssl is opt-in (MAP_PG_SSL=true) for managed PG.
export const PG_CONFIG = {
  connectionString: process.env.MAP_DATABASE_URL || process.env.DATABASE_URL || undefined,
  host: process.env.MAP_PG_HOST || 'localhost',
  port: Number(process.env.MAP_PG_PORT || 5432),
  user: process.env.MAP_PG_USER || 'postgres',
  password: process.env.MAP_PG_PASSWORD || undefined,
  database: process.env.MAP_PG_DATABASE || 'map',
  ssl: process.env.MAP_PG_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
  max: Number(process.env.MAP_PG_POOL_MAX || 10),
};

// Resolved database config the entry points hand to openDb().
export const DB_CONFIG = DB_DRIVER === 'postgres'
  ? { driver: 'postgres', ...PG_CONFIG }
  : { driver: 'sqlite', url: DB_PATH };

// --- tenancy ---
// Stable ids for the bootstrap organization + workspace. Requests that don't
// carry an X-Workspace-Id resolve here, so single-tenant/local use and the
// existing API are unchanged while every row is still workspace-scoped.
export const DEFAULT_ORG_ID = 'org_default';
export const DEFAULT_WORKSPACE_ID = 'ws_default';

// --- authentication + RBAC ---
// Identity is OFF by default so single-tenant/local-dev and every existing
// client keep working exactly as before: with no auth configured the workspace
// is still chosen by the X-Workspace-Id header (default when absent) and no
// permission checks run. Set MAP_AUTH_SECRET (used to sign session tokens) to
// turn authentication ON; once on, every data route requires a bearer token,
// the workspace is derived from the principal's memberships (the header is no
// longer trusted on its own), and RBAC is enforced. MAP_AUTH_REQUIRED=true
// forces it on even without a secret (a random ephemeral secret is generated).
export const AUTH_SECRET = process.env.MAP_AUTH_SECRET || null;
export const AUTH_REQUIRED = process.env.MAP_AUTH_REQUIRED === 'true';
export const AUTH_ENABLED = AUTH_REQUIRED || !!AUTH_SECRET;
// Session/token lifetime (seconds). A minted session token is valid until this
// elapses or the session is explicitly revoked (logout), whichever comes first.
export const AUTH_SESSION_TTL_SECONDS = Number(process.env.MAP_AUTH_SESSION_TTL || 60 * 60 * 12);
// Clock skew tolerance (seconds) when validating IdP assertion timestamps.
export const AUTH_CLOCK_SKEW_SECONDS = Number(process.env.MAP_AUTH_CLOCK_SKEW || 120);

// --- evidence signing (Ed25519) + key rotation ---
// Every evidence bundle is signed: the engine still computes the canonical
// evidenceHash deterministically; signing only WRAPS that hash with an Ed25519
// signature so an auditor can confirm provenance offline. Signing is a KEYSET:
// one ACTIVE private key signs new bundles and stamps its keyId into
// signature.json, plus a published registry of PUBLIC keys (keyed by keyId) so
// an auditor can verify ANY historical bundle across rotations.
//
//   * ACTIVE key — MAP_SIGNING_KEY (base64 PKCS8 DER, 32-byte Ed25519) from a
//     secrets manager, with MAP_SIGNING_KEY_ID naming it. On a laptop with none
//     set, one is generated and persisted to <artifacts>/signing.key (mode 0600)
//     so the demo signs out of the box.
//   * PUBLISHED PUBLIC KEYSET — MAP_SIGNING_PUBLIC_KEYSET, a JSON object
//     { "<keyId>": "<base64 SPKI DER | PEM>", ... } of previously-active public
//     keys (also accepted base64-encoded, and as MAP_SIGNING_PUBLIC_KEYSET_FILE
//     pointing at a JSON file or a saved GET /api/signing-key response). The
//     active key's own public is ALWAYS merged in by signing.js, so rotation
//     only ADDS entries and never changes any existing bundle's evidenceHash.
//
// ROTATION: set MAP_SIGNING_KEY/MAP_SIGNING_KEY_ID to the new key and add the
// previous key's PUBLIC half to MAP_SIGNING_PUBLIC_KEYSET. Old bundles keep
// verifying via their stamped keyId; new bundles sign with the new key. Private
// keys never leave the server and are never written into a bundle.
export const SIGNING_KEY = process.env.MAP_SIGNING_KEY || null;
export const SIGNING_KEY_ID = process.env.MAP_SIGNING_KEY_ID || 'default';

// Parse a published-keyset spec: a JSON object { keyId -> publicKey }, or the
// full GET /api/signing-key response ({ keys: { keyId -> publicKey } }). Accepts
// base64-encoded JSON too (secrets managers often store opaque blobs). Returns
// a plain { keyId -> publicKeyString } map; never throws (bad input -> {}).
function parseSigningKeyset(raw) {
  if (!raw || typeof raw !== 'string') return {};
  let text = raw.trim();
  if (!text.startsWith('{')) {
    try {
      const decoded = Buffer.from(text, 'base64').toString('utf8').trim();
      if (decoded.startsWith('{')) text = decoded;
    } catch { /* not base64; fall through */ }
  }
  let obj;
  try { obj = JSON.parse(text); } catch { return {}; }
  const map = obj && typeof obj === 'object' && obj.keys && typeof obj.keys === 'object' ? obj.keys : obj;
  const out = {};
  if (map && typeof map === 'object') {
    for (const [keyId, pub] of Object.entries(map)) {
      if (typeof pub === 'string' && pub) out[keyId] = pub;
    }
  }
  return out;
}

const _keysetFile = process.env.MAP_SIGNING_PUBLIC_KEYSET_FILE;
const _keysetRaw = process.env.MAP_SIGNING_PUBLIC_KEYSET
  || (_keysetFile && fs.existsSync(_keysetFile) ? fs.readFileSync(_keysetFile, 'utf8') : '');
// The configured registry of PUBLISHED PUBLIC keys (previous keys). signing.js
// merges the ACTIVE key's own public over this, so the active key is always
// verifiable and this map only needs prior keys.
export const SIGNING_PUBLIC_KEYSET = Object.freeze(parseSigningKeyset(_keysetRaw));

// --- cutover approval gate (go/no-go system-of-record) ---
// The sign-off roles a cutover must collect before it can be marked "approved",
// as a comma-separated list (e.g. "data-owner,security,compliance"). Matching is
// case-insensitive. Empty/unset (the default) means no sign-offs are required,
// so the gate reduces to the verdict rule alone (PASS, or WARN with an explicit
// override + reason; FAIL/ERROR/pending can never be approved). This is the only
// configurable part of the gate — the verdict rule itself is not weakenable.
export const CUTOVER_REQUIRED_SIGNOFFS = normalizeSignoffRoles(process.env.MAP_CUTOVER_REQUIRED_SIGNOFFS || '');

// --- evidence storage (where run bundles are published) ---
// 'local' (default) keeps bundles on disk under RUNS_DIR. 's3' publishes them to
// an S3-compatible bucket with per-run prefixes and Object Lock (WORM), so an
// auditor's evidence cannot be altered after the fact.
export const EVIDENCE_STORE = (process.env.MAP_EVIDENCE_STORE || 'local').toLowerCase();
export const S3_CONFIG = {
  bucket: process.env.MAP_S3_BUCKET || null,
  prefix: process.env.MAP_S3_PREFIX || 'runs',
  region: process.env.MAP_S3_REGION || process.env.AWS_REGION || 'us-east-1',
  endpoint: process.env.MAP_S3_ENDPOINT || undefined,          // MinIO / S3-compatible
  forcePathStyle: process.env.MAP_S3_FORCE_PATH_STYLE === 'true' || !!process.env.MAP_S3_ENDPOINT,
  lockMode: (process.env.MAP_EVIDENCE_LOCK_MODE || 'GOVERNANCE').toUpperCase(), // GOVERNANCE | COMPLIANCE
  retentionDays: Number(process.env.MAP_EVIDENCE_RETENTION_DAYS || 3650),
};

// Resolve a (possibly relative) data file path against DATA_ROOT and CONFINE it
// to that root. A table-pair descriptor's `path` is attacker-influenced input;
// without this check a value like '../../etc/passwd' (or an absolute path
// elsewhere on the host) would resolve outside DATA_ROOT and let a run read an
// arbitrary file. We resolve, then require the result to live under DATA_ROOT —
// rejecting traversal and out-of-root absolute paths. Operators who legitimately
// need a different location point MAP_DATA_ROOT at it.
export function resolveDataPath(p) {
  if (!p) return p;
  const resolved = path.resolve(DATA_ROOT, p); // an absolute p ignores the base
  const rel = path.relative(DATA_ROOT, resolved);
  const escapes = rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
  if (escapes) {
    const err = new Error(`Data path is outside the allowed data root (MAP_DATA_ROOT): ${p}`);
    err.code = 'PATH_OUTSIDE_ROOT';
    throw err;
  }
  return resolved;
}

// Display a stored absolute path relative to the repo root (avoids leaking the
// absolute server layout in API responses).
export function relativeToRoot(absPath) {
  if (!absPath) return absPath;
  const rel = path.relative(REPO_ROOT, absPath);
  return rel.startsWith('..') ? absPath : rel;
}

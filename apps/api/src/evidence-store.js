// evidence-store.js
// Where a run's evidence bundle lives after the engine writes it. The engine
// always writes the three files to RUNS_DIR/<runId>/ first (unchanged); the
// store then PUBLISHES them to the system of record and returns a locator per
// file that gets persisted on the run.
//
//   local (default) — the locator IS the on-disk path; publish is a no-op.
//   s3              — upload each file to s3://<bucket>/<prefix>/<runId>/<name>
//                     with S3 Object Lock (WORM): once written, the evidence
//                     cannot be overwritten or deleted until the retention date.
//
// Reads dispatch on the locator scheme (s3:// vs a local path), so a run keeps
// reading correctly regardless of the current default. NOTHING here computes or
// alters a verdict, count, or hash — the engine already did that before publish,
// so the evidence hash is identical no matter where the bundle is stored.

import fs from 'node:fs';
import path from 'node:path';
import { EVIDENCE_STORE, S3_CONFIG } from './config.js';

// --- S3 client seam (lazy real SDK; injectable for tests) -------------------
// The façade is intentionally tiny so a test fake is trivial and we don't couple
// to @aws-sdk command classes. @aws-sdk/client-s3 is an OPTIONAL dependency,
// imported only when an S3 call actually happens.
async function defaultS3ClientFactory(cfg) {
  const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } =
    await import('@aws-sdk/client-s3');
  const s3 = new S3Client({ region: cfg.region, endpoint: cfg.endpoint, forcePathStyle: cfg.forcePathStyle });
  return {
    putObject: (i) => s3.send(new PutObjectCommand(i)),
    getObject: (i) => s3.send(new GetObjectCommand(i)),
    deleteObject: (i) => s3.send(new DeleteObjectCommand(i)),
  };
}
let _clientFactory = defaultS3ClientFactory;
let _client = null;
export function _setS3ClientFactory(fn) { _clientFactory = fn; _client = null; } // tests
export function _resetS3Client() { _client = null; }
async function s3Client() {
  if (!_client) _client = await _clientFactory(S3_CONFIG);
  return _client;
}

const CONTENT_TYPE = {
  'reconciliation.json': 'application/json',
  'manifest.json': 'application/json',
  'report.html': 'text/html; charset=utf-8',
};
function contentTypeFor(name) { return CONTENT_TYPE[path.basename(name)] || 'application/octet-stream'; }

async function bodyToBuffer(Body) {
  if (Body == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(Body)) return Body;
  if (typeof Body.transformToByteArray === 'function') return Buffer.from(await Body.transformToByteArray());
  if (typeof Body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    for await (const c of Body) chunks.push(Buffer.from(c));
    return Buffer.concat(chunks);
  }
  return Buffer.from(Body);
}

function parseS3Uri(uri) {
  const m = /^s3:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (!m) throw new Error(`Not an s3:// locator: ${uri}`);
  return { bucket: m[1], key: m[2] };
}

// --- stores -----------------------------------------------------------------

// Local store: files already on disk; the locator is the path itself.
export function createLocalEvidenceStore() {
  return {
    type: 'local',
    async publish(_runId, localPaths, _opts = {}) {
      return { ...localPaths }; // no-op: the path IS the locator
    },
  };
}

// S3 store: upload each file under a per-run prefix with Object Lock (WORM).
export function createS3EvidenceStore(config = {}) {
  const cfg = { ...S3_CONFIG, ...config };
  if (!cfg.bucket) throw new Error('S3 evidence store requires a bucket (MAP_S3_BUCKET).');
  return {
    type: 's3',
    cfg,
    async publish(runId, localPaths, opts = {}) {
      const client = await s3Client();
      const retainUntil = new Date(Date.now() + cfg.retentionDays * 86400_000);
      // Multi-tenant isolation: when a workspace is supplied the evidence lands
      // under a per-workspace prefix so tenants never share an object path.
      const scope = opts.workspaceId ? `${opts.workspaceId}/${runId}` : `${runId}`;
      const out = {};
      for (const [kind, localPath] of Object.entries(localPaths)) {
        if (!localPath) continue;
        const name = path.basename(localPath);
        const key = `${cfg.prefix}/${scope}/${name}`.replace(/^\/+/, '');
        await client.putObject({
          Bucket: cfg.bucket,
          Key: key,
          Body: fs.readFileSync(localPath),
          ContentType: contentTypeFor(name),
          // WORM: lock the object so the evidence is immutable until retainUntil.
          ObjectLockMode: cfg.lockMode,                 // GOVERNANCE | COMPLIANCE
          ObjectLockRetainUntilDate: retainUntil,
        });
        out[kind] = `s3://${cfg.bucket}/${key}`;
      }
      return out;
    },
  };
}

let _default = null;
export function getEvidenceStore() {
  if (_default) return _default;
  _default = EVIDENCE_STORE === 's3' ? createS3EvidenceStore() : createLocalEvidenceStore();
  return _default;
}
export function _resetEvidenceStore() { _default = null; }

// --- publish + read (used by the runner and the run routes) -----------------

// Publish a run's local bundle to the configured (or injected) store; returns
// the locator per file to persist on the run. Pass { workspaceId } to scope the
// stored objects to a tenant (S3 keys get a per-workspace prefix).
export async function publishEvidence(runId, localPaths, store = getEvidenceStore(), opts = {}) {
  return store.publish(runId, localPaths, opts);
}

// Read one artifact's bytes by its stored locator (local path or s3:// URI).
export async function readArtifactBytes(locator) {
  if (!locator) throw new Error('No artifact locator.');
  if (locator.startsWith('s3://')) {
    const { bucket, key } = parseS3Uri(locator);
    const client = await s3Client();
    const res = await client.getObject({ Bucket: bucket, Key: key });
    return bodyToBuffer(res.Body);
  }
  return fs.readFileSync(locator); // local path
}

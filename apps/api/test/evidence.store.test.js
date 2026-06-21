// evidence.store.test.js
// 3a. Production evidence storage: S3-compatible object storage with Object Lock
// (WORM). Covered: the local store is a no-op (path == locator); the S3 store
// uploads each artifact under a per-run prefix WITH a lock mode + retain-until
// date; a locked object cannot be overwritten or deleted (WORM); reads dispatch
// by locator; and an end-to-end run published to S3 yields the SAME evidence
// hash as a local run (storage never changes the verdict or hash).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/db.js';
import { createStore, publicRun } from '../src/store.js';
import { createServer } from '../src/server.js';
import { executeRun } from '../src/runner.js';
import {
  createLocalEvidenceStore,
  createS3EvidenceStore,
  publishEvidence,
  readArtifactBytes,
  _setS3ClientFactory,
  _resetS3Client,
} from '../src/evidence-store.js';

const SRC = 'packages/verification-engine/examples/source.csv';
const BROKEN = 'packages/verification-engine/examples/target_broken.csv';

// An in-memory S3-compatible fake. Enforces Object Lock: a locked object whose
// retain-until is in the future cannot be overwritten or deleted.
function fakeS3() {
  const objects = new Map(); // "bucket/key" -> { body, contentType, lockMode, retainUntil }
  const puts = [];
  const locked = (o) => o && o.retainUntil && new Date(o.retainUntil).getTime() > Date.now();
  return {
    objects, puts,
    async putObject(i) {
      const id = `${i.Bucket}/${i.Key}`;
      const existing = objects.get(id);
      if (locked(existing)) {
        const err = new Error('Object is WORM-locked and cannot be overwritten.');
        err.name = 'AccessDenied';
        throw err;
      }
      objects.set(id, {
        body: Buffer.from(i.Body), contentType: i.ContentType,
        lockMode: i.ObjectLockMode, retainUntil: i.ObjectLockRetainUntilDate,
      });
      puts.push(i);
      return {};
    },
    async getObject(i) {
      const o = objects.get(`${i.Bucket}/${i.Key}`);
      if (!o) { const e = new Error('NoSuchKey'); e.name = 'NoSuchKey'; throw e; }
      return { Body: o.body, ContentType: o.contentType };
    },
    async deleteObject(i) {
      const o = objects.get(`${i.Bucket}/${i.Key}`);
      if (locked(o)) { const e = new Error('Object is WORM-locked.'); e.name = 'AccessDenied'; throw e; }
      objects.delete(`${i.Bucket}/${i.Key}`);
      return {};
    },
  };
}

function useFakeS3() {
  const client = fakeS3();
  _setS3ClientFactory(async () => client);
  _resetS3Client();
  return client;
}

async function localFailRun(store, tp) {
  await store.createRun({ projectId: tp.project_id, tablePairId: tp.id });
  const claimed = await store.claimNextRun();
  return executeRun(store, claimed, tp, { evidenceStore: createLocalEvidenceStore() });
}

test('local evidence store is a no-op: the path is the locator', async () => {
  const store = createLocalEvidenceStore();
  const out = await store.publish('run_x', { evidence: '/tmp/a/reconciliation.json', report: '/tmp/a/report.html' });
  assert.deepEqual(out, { evidence: '/tmp/a/reconciliation.json', report: '/tmp/a/report.html' });
});

test('S3 store uploads each artifact under a per-run prefix with Object Lock (WORM)', async () => {
  const client = useFakeS3();
  // stage local files to publish
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-'));
  fs.writeFileSync(path.join(dir, 'reconciliation.json'), '{"verdict":"FAIL"}');
  fs.writeFileSync(path.join(dir, 'report.html'), '<html>report</html>');
  fs.writeFileSync(path.join(dir, 'manifest.json'), '{"evidenceHash":"sha256:x"}');

  const s3 = createS3EvidenceStore({ bucket: 'evi', prefix: 'runs', lockMode: 'COMPLIANCE', retentionDays: 3650 });
  const loc = await publishEvidence('run_42', {
    evidence: path.join(dir, 'reconciliation.json'),
    report: path.join(dir, 'report.html'),
    manifest: path.join(dir, 'manifest.json'),
  }, s3);

  assert.equal(loc.evidence, 's3://evi/runs/run_42/reconciliation.json');
  assert.equal(loc.report, 's3://evi/runs/run_42/report.html');
  assert.equal(client.puts.length, 3);
  for (const p of client.puts) {
    assert.equal(p.ObjectLockMode, 'COMPLIANCE');
    assert.ok(p.ObjectLockRetainUntilDate instanceof Date && p.ObjectLockRetainUntilDate.getTime() > Date.now(), 'future retain-until');
    assert.ok(p.Key.startsWith('runs/run_42/'), 'per-run prefix');
  }
  // read back by locator
  assert.equal((await readArtifactBytes(loc.report)).toString(), '<html>report</html>');
});

test('WORM: a locked object cannot be overwritten or deleted', async () => {
  const client = useFakeS3();
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-'));
  const f = path.join(dir, 'reconciliation.json');
  fs.writeFileSync(f, '{"v":1}');
  const s3 = createS3EvidenceStore({ bucket: 'evi', prefix: 'p', lockMode: 'COMPLIANCE', retentionDays: 30 });
  await publishEvidence('run_w', { evidence: f }, s3);

  // re-publishing the same run (same key) must be rejected by the lock
  fs.writeFileSync(f, '{"v":2}');
  await assert.rejects(() => publishEvidence('run_w', { evidence: f }, s3), /WORM|locked|denied/i);
  // direct delete is rejected too
  await assert.rejects(() => client.deleteObject({ Bucket: 'evi', Key: 'p/run_w/reconciliation.json' }), /locked/i);
});

test('run published to S3 yields the SAME evidence hash as a local run, and the report serves from S3', async () => {
  // local baseline
  const storeA = createStore(await openDb(':memory:'));
  const projA = await storeA.createProject({ name: 'A' });
  const tpA = await storeA.createTablePair(projA.id, {
    name: 'p', source: { type: 'csv', path: SRC }, target: { type: 'csv', path: BROKEN }, keyColumns: ['id'], rules: {},
  });
  const localRun = await localFailRun(storeA, tpA);
  const localHash = publicRun(localRun).evidenceHash;
  assert.match(localHash, /^sha256:[0-9a-f]{64}$/);

  // same data, published to S3 (fake), served over HTTP
  const client = useFakeS3();
  const store = createStore(await openDb(':memory:'));
  const app = createServer(store);
  const srv = await new Promise((r) => { const x = app.listen(0, () => r(x)); });
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const project = await store.createProject({ name: 'S3' });
    const tp = await store.createTablePair(project.id, {
      name: 'p', source: { type: 'csv', path: SRC }, target: { type: 'csv', path: BROKEN }, keyColumns: ['id'], rules: {},
    });
    const s3 = createS3EvidenceStore({ bucket: 'evi', prefix: 'runs', lockMode: 'GOVERNANCE', retentionDays: 3650 });
    await store.createRun({ projectId: project.id, tablePairId: tp.id });
    const claimed = await store.claimNextRun();
    const run = await executeRun(store, claimed, tp, { evidenceStore: s3 });

    assert.equal(run.status, 'completed');
    const pub = publicRun(run);
    assert.equal(pub.evidenceHash, localHash, 'storage backend must not change the evidence hash');
    assert.ok(pub.artifacts.reportHtmlPath.startsWith('s3://'), 'locator points at S3');

    // The report endpoint streams bytes back from the (fake) S3 object.
    const rep = await fetch(`${base}/api/runs/${run.id}/report`);
    assert.equal(rep.status, 200);
    const html = await rep.text();
    assert.ok(html.includes('<html') || html.length > 0);
    // evidence download too
    const ev = await fetch(`${base}/api/runs/${run.id}/evidence`);
    assert.equal(ev.status, 200);
    assert.equal(ev.headers.get('content-type'), 'application/json');
  } finally { srv.close(); _resetS3Client(); }
});

// test/controls.test.js
// Regulatory control mapping + the per-migration compliance pack.
//
// Control mapping: a migration (table pair) can be mapped to named controls in a
// framework (SOX/Basel/RBI/SEBI/GDPR); re-mapping the same control is idempotent
// (updates, never duplicates); an unknown framework is 400; mappings list and
// delete; map/unmap requires control:manage (owner/admin/engineer) while all
// roles can read; map + unmap are audited.
//
// Compliance pack (GET /api/runs/:id/compliance-pack):
//   * COMPLETE — contains the verdict, the SIGNED evidence (alg/keyId/publicKey/
//     evidenceHash/signature), >=1 control mapping, a non-empty audit trail, and
//     a packHash that is a faithful fingerprint of the pack content;
//   * REPRODUCIBLE — exporting the same run + controls twice yields an IDENTICAL
//     packHash and identical content (everything but generatedAt + auditTrail);
//   * compliance:export is owner/admin/auditor only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { freshAuthApp, provision, addMember, completedRun } from './_harness4.js';
import { stableStringify } from '../src/audit.js';

// Recompute the content fingerprint exactly as the store does, from a returned
// pack — proves packHash covers precisely the verification substance.
function recomputePackHash(pack) {
  const content = {
    schema: pack.schema,
    workspaceId: pack.workspaceId,
    migration: pack.migration,
    run: pack.run,
    signedEvidence: pack.signedEvidence,
    controlMappings: pack.controlMappings,
  };
  return 'sha256:' + crypto.createHash('sha256').update(stableStringify(content), 'utf8').digest('hex');
}

test('controls: map / idempotent re-map / invalid framework / list / delete', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const path = `/api/table-pairs/${ctx.tp.id}/controls`;

    // Map SOX-404 (framework is case-insensitive on input).
    const m1 = await app.call(path, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { framework: 'sox', controlId: 'SOX-404', controlName: 'ICFR', note: 'first' },
    });
    assert.equal(m1.status, 201, m1.text);
    assert.equal(m1.body.framework, 'SOX', 'stored uppercase');
    assert.equal(m1.body.controlName, 'ICFR');

    // Map a second framework.
    await app.call(path, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { framework: 'GDPR', controlId: 'Art-5', controlName: 'Integrity' },
    });

    // Idempotent re-map of SOX-404 updates rather than duplicating.
    const m1b = await app.call(path, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { framework: 'SOX', controlId: 'SOX-404', controlName: 'ICFR (updated)', note: 'second' },
    });
    assert.equal(m1b.status, 201);
    assert.equal(m1b.body.id, m1.body.id, 're-map keeps the same row id');
    assert.equal(m1b.body.controlName, 'ICFR (updated)', 're-map updates the name');

    // Unknown framework -> 400.
    const bad = await app.call(path, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { framework: 'HIPAA', controlId: 'x' },
    });
    assert.equal(bad.status, 400, 'unknown framework rejected');

    // List: exactly two mappings (SOX-404 deduped + GDPR Art-5).
    const list = await app.call(path, { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(list.status, 200);
    assert.equal(list.body.length, 2, 'idempotent: no duplicate SOX-404');

    // Delete the SOX mapping.
    const del = await app.call(`/api/controls/${m1.body.id}`, { method: 'DELETE', token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(del.status, 200, del.text);
    const after = await app.call(path, { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(after.body.length, 1, 'one mapping remains after delete');
  } finally { app.srv.close(); }
});

test('controls: RBAC — manage is owner/admin/engineer; all roles read; map+unmap audited', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const engineerTok = await addMember(app, ctx, 'eng-1', 'engineer');
    const auditorTok = await addMember(app, ctx, 'aud-1', 'auditor');
    const viewerTok = await addMember(app, ctx, 'view-1', 'viewer');
    const path = `/api/table-pairs/${ctx.tp.id}/controls`;
    const mapAs = (tok, controlId) => app.call(path, {
      method: 'POST', token: tok, ws: ctx.ws.id, body: { framework: 'RBI', controlId },
    });

    assert.equal((await mapAs(viewerTok, 'V-1')).status, 403, 'viewer cannot map');
    assert.equal((await mapAs(auditorTok, 'A-1')).status, 403, 'auditor cannot map (read-only)');
    const eng = await mapAs(engineerTok, 'E-1');
    assert.equal(eng.status, 201, 'engineer can map');

    // Every role can READ the mappings.
    for (const tok of [viewerTok, auditorTok, engineerTok, ctx.ownerToken]) {
      assert.equal((await app.call(path, { token: tok, ws: ctx.ws.id })).status, 200);
    }

    // map + unmap recorded in the audit log.
    await app.call(`/api/controls/${eng.body.id}`, { method: 'DELETE', token: ctx.ownerToken, ws: ctx.ws.id });
    const mapped = await app.call('/api/audit?action=control.mapped', { token: ctx.ownerToken, ws: ctx.ws.id });
    const unmapped = await app.call('/api/audit?action=control.unmapped', { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.ok(mapped.body.entries.some((e) => e.targetId === ctx.tp.id), 'control.mapped audited');
    assert.ok(unmapped.body.entries.some((e) => e.targetId === ctx.tp.id), 'control.unmapped audited');
  } finally { app.srv.close(); }
});

test('compliance pack: COMPLETE — verdict + signed evidence + controls + audit trail + valid packHash', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const runId = await completedRun(app, ctx, ctx.ownerToken);
    // Map a couple of controls to the migration.
    await app.call(`/api/table-pairs/${ctx.tp.id}/controls`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { framework: 'SOX', controlId: 'SOX-404', controlName: 'ICFR' },
    });
    await app.call(`/api/table-pairs/${ctx.tp.id}/controls`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { framework: 'BASEL', controlId: 'BCBS-239' },
    });

    const res = await app.call(`/api/runs/${runId}/compliance-pack`, { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(res.status, 200, res.text);
    assert.match(res.headers.get('content-disposition') || '', /compliance-pack-.*\.json/, 'served as a downloadable bundle');
    const pack = res.body;

    // schema + verdict
    assert.equal(pack.schema, 'map.compliance-pack/v1');
    assert.equal(pack.run.id, runId);
    assert.ok(pack.run.verdict, 'verdict present in the pack');
    assert.ok(pack.run.evidenceHash && pack.run.evidenceHash.startsWith('sha256:'), 'evidence hash present');

    // signed evidence (Ed25519 over the evidenceHash)
    assert.ok(pack.signedEvidence, 'signed evidence present');
    for (const k of ['alg', 'keyId', 'publicKey', 'evidenceHash', 'signature']) {
      assert.ok(pack.signedEvidence[k] != null, `signedEvidence.${k} present`);
    }
    assert.equal(pack.signedEvidence.alg, 'ed25519');
    assert.equal(pack.signedEvidence.evidenceHash, pack.run.evidenceHash, 'signature is over the run evidence hash');

    // control mappings
    assert.equal(pack.controlMappings.length, 2, 'both control mappings included');
    assert.ok(pack.controlMappings.every((c) => c.framework && c.controlId), 'mappings carry framework + controlId');

    // audit trail (non-empty: at least the run.triggered + control.mapped entries)
    assert.ok(Array.isArray(pack.auditTrail) && pack.auditTrail.length > 0, 'audit trail present + non-empty');
    assert.ok(pack.auditTrail.some((e) => e.action === 'run.triggered'), 'trail includes run.triggered');

    // packHash present + a faithful fingerprint of the pack content
    assert.ok(pack.packHash && pack.packHash.startsWith('sha256:'), 'packHash present');
    assert.equal(recomputePackHash(pack), pack.packHash, 'packHash correctly recomputed from content');

    // evidence reference is hash-anchored + downloadable
    assert.equal(pack.evidenceReference.evidenceHash, pack.run.evidenceHash);
    assert.equal(pack.evidenceReference.downloadLink, `/api/runs/${runId}/evidence`);
  } finally { app.srv.close(); }
});

test('compliance pack: REPRODUCIBLE — two exports yield identical packHash + content', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const runId = await completedRun(app, ctx, ctx.ownerToken);
    await app.call(`/api/table-pairs/${ctx.tp.id}/controls`, {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { framework: 'SEBI', controlId: 'LODR-33' },
    });

    const first = (await app.call(`/api/runs/${runId}/compliance-pack`, { token: ctx.ownerToken, ws: ctx.ws.id })).body;
    const second = (await app.call(`/api/runs/${runId}/compliance-pack`, { token: ctx.ownerToken, ws: ctx.ws.id })).body;

    // The fingerprint is identical across exports.
    assert.equal(first.packHash, second.packHash, 'packHash is reproducible');

    // The whole content (everything except the volatile generatedAt + the
    // append-only auditTrail) is byte-identical across exports.
    const strip = (p) => { const c = { ...p }; delete c.generatedAt; delete c.auditTrail; return c; };
    assert.deepEqual(strip(first), strip(second), 'pack content is reproducible (modulo generatedAt + trail)');
    // generatedAt is allowed to differ (it is provenance, not part of the hash).
    assert.ok(first.generatedAt && second.generatedAt, 'each export is timestamped');
  } finally { app.srv.close(); }
});

test('compliance pack: RBAC — export is owner/admin/auditor only', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const runId = await completedRun(app, ctx, ctx.ownerToken);
    const engineerTok = await addMember(app, ctx, 'eng-1', 'engineer');
    const auditorTok = await addMember(app, ctx, 'aud-1', 'auditor');
    const viewerTok = await addMember(app, ctx, 'view-1', 'viewer');

    const exportAs = (tok) => app.call(`/api/runs/${runId}/compliance-pack`, { token: tok, ws: ctx.ws.id });
    assert.equal((await exportAs(viewerTok)).status, 403, 'viewer cannot export');
    assert.equal((await exportAs(engineerTok)).status, 403, 'engineer cannot export');
    assert.equal((await exportAs(auditorTok)).status, 200, 'auditor (compliance seat) can export');
    assert.equal((await exportAs(ctx.ownerToken)).status, 200, 'owner can export');

    // The export itself is audited.
    const exported = await app.call('/api/audit?action=compliance.exported', { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.ok(exported.body.entries.some((e) => e.targetId === runId), 'compliance.exported audited');
  } finally { app.srv.close(); }
});

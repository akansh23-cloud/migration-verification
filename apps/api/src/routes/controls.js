// routes/controls.js
// Regulatory control mapping + the per-migration compliance pack. A migration (a
// table pair) can be mapped to named controls in a compliance framework (SOX /
// Basel / RBI / SEBI / GDPR); these are attestation metadata that travel in the
// compliance pack and NEVER affect a verdict, count, hash, or evidence.
//
// The compliance pack (GET /api/runs/:id/compliance-pack) is a single,
// self-contained, reproducible bundle for a run: the migration definition, the
// verdict + counts, the SIGNED evidence, the control mappings, and the relevant
// slice of the immutable audit trail — with a deterministic `packHash` over the
// verification substance. Mapping/unmapping and every export are audited.
//
// RBAC: read mappings = `control:read`; map/unmap = `control:manage`
// (owner/admin/engineer); export the pack = `compliance:export`
// (owner/admin/auditor).

import { Router } from 'express';
import { publicControlMapping } from '../store.js';
import { asyncHandler, httpError } from './_helpers.js';
import { actorFromReq, AUDIT_ACTIONS } from '../audit.js';

// Recognized compliance frameworks. Input is case-insensitive; stored uppercase.
export const FRAMEWORKS = ['SOX', 'BASEL', 'RBI', 'SEBI', 'GDPR'];
const FRAMEWORK_SET = new Set(FRAMEWORKS);

export function controlsRouter({ guard } = {}) {
  const router = Router();
  const allow = guard || (() => (req, res, next) => next());

  // POST /api/table-pairs/:tablePairId/controls  { framework, controlId, controlName?, note? }
  router.post('/table-pairs/:tablePairId/controls', allow('control:manage'), asyncHandler(async (req, res) => {
    const tp = await req.store.getTablePair(req.params.tablePairId);
    if (!tp) throw httpError(404, `Table pair not found: ${req.params.tablePairId}`);
    const { framework, controlId, controlName, note } = req.body || {};
    const fw = String(framework || '').toUpperCase();
    if (!FRAMEWORK_SET.has(fw)) throw httpError(400, `"framework" must be one of: ${FRAMEWORKS.join(', ')}`, { frameworks: FRAMEWORKS });
    if (!controlId || typeof controlId !== 'string' || !controlId.trim()) {
      throw httpError(400, 'A "controlId" is required (e.g. "SOX-404").');
    }
    const mapping = await req.store.upsertControlMapping({
      tablePairId: tp.id, framework: fw, controlId: controlId.trim(),
      controlName: controlName != null ? String(controlName) : null,
      note: note != null ? String(note) : null,
      createdBy: actorFromReq(req).actorSubject,
    });
    await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.CONTROL_MAPPED,
      targetType: 'table_pair', targetId: tp.id,
      metadata: { framework: fw, controlId: controlId.trim() },
    });
    res.status(201).json(publicControlMapping(mapping));
  }));

  // GET /api/table-pairs/:tablePairId/controls
  router.get('/table-pairs/:tablePairId/controls', allow('control:read'), asyncHandler(async (req, res) => {
    const tp = await req.store.getTablePair(req.params.tablePairId);
    if (!tp) throw httpError(404, `Table pair not found: ${req.params.tablePairId}`);
    res.json((await req.store.listControlMappings(tp.id)).map(publicControlMapping));
  }));

  // DELETE /api/controls/:id
  router.delete('/controls/:id', allow('control:manage'), asyncHandler(async (req, res) => {
    const existing = await req.store.getControlMapping(req.params.id);
    if (!existing) throw httpError(404, `Control mapping not found: ${req.params.id}`);
    await req.store.deleteControlMapping(req.params.id);
    await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.CONTROL_UNMAPPED,
      targetType: 'table_pair', targetId: existing.table_pair_id,
      metadata: { framework: existing.framework, controlId: existing.control_id },
    });
    res.json({ ok: true });
  }));

  // GET /api/runs/:id/compliance-pack  — the per-migration compliance pack
  router.get('/runs/:id/compliance-pack', allow('compliance:export'), asyncHandler(async (req, res) => {
    const run = await req.store.getRun(req.params.id);
    if (!run) throw httpError(404, `Run not found: ${req.params.id}`);
    if (!run.evidence_hash) throw httpError(409, 'This run has no completed evidence to export.');
    const pack = await req.store.assembleCompliancePack(run.id);
    // Record the export AFTER assembling, so the pack's own trail snapshot does
    // not include this export. Fail-closed (awaited).
    await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.COMPLIANCE_EXPORTED,
      targetType: 'run', targetId: run.id,
      metadata: { packHash: pack.packHash, controls: pack.controlMappings.length },
    });
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="compliance-pack-${run.id}.json"`);
    res.send(JSON.stringify(pack, null, 2));
  }));

  return router;
}

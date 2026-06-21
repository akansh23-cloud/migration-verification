// routes/audit.js
// The read-only audit surface. The trail is APPEND-ONLY and tamper-evident: it
// is written internally as security-relevant actions happen (run triggered,
// evidence exported, cutover approved/rejected, connection profile created,
// membership changed) and can only be QUERIED, VERIFIED, and EXPORTED here.
//
// There is deliberately NO create/update/delete route for audit entries — the
// store exposes append + read only, and append is reachable solely from the
// internal action handlers, never from a client. Attempting to PUT/PATCH/DELETE
// an entry hits the API's 404 (no such route). The exported chain carries each
// entry's hash + prev_hash so a third party can re-verify it independently.
//
// RBAC: reads require `audit:read`, export requires `audit:export` (owner /
// admin / auditor). No-op guards when auth is off.

import { Router } from 'express';
import { publicAuditEntry } from '../store.js';
import { asyncHandler } from './_helpers.js';

export function auditRouter({ guard } = {}) {
  const router = Router();
  const allow = guard || (() => (req, res, next) => next());

  // GET /api/audit  — query the workspace trail (newest first), with filters:
  //   ?action= &actor= &targetType= &targetId= &since= &until= &limit= &offset=
  router.get('/audit', allow('audit:read'), asyncHandler(async (req, res) => {
    const { action, actor, targetType, targetId, since, until } = req.query;
    const limit = req.query.limit != null ? Number(req.query.limit) : 100;
    const offset = req.query.offset != null ? Number(req.query.offset) : 0;
    const rows = await req.store.listAuditEntries({
      action: action || null,
      actorSubject: actor || null,
      targetType: targetType || null,
      targetId: targetId || null,
      since: since || null,
      until: until || null,
      limit, offset, order: 'desc',
    });
    const count = await req.store.countAuditEntries();
    res.json({ count, entries: rows.map(publicAuditEntry) });
  }));

  // GET /api/audit/verify  — recompute + check the chain integrity end-to-end.
  router.get('/audit/verify', allow('audit:read'), asyncHandler(async (req, res) => {
    const result = await req.store.verifyAuditChain();
    res.status(result.ok ? 200 : 409).json(result);
  }));

  // GET /api/audit/export  — download the full chain (NDJSON by default; ?format=json
  // for a JSON array). Ordered by seq ASC; includes hashes for offline verification.
  router.get('/audit/export', allow('audit:export'), asyncHandler(async (req, res) => {
    const rows = (await req.store.allAuditEntries()).map(publicAuditEntry);
    const ws = req.workspace?.id || 'workspace';
    if ((req.query.format || 'ndjson') === 'json') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="audit-${ws}.json"`);
      return res.send(JSON.stringify({ workspaceId: req.workspace?.id ?? null, entries: rows }, null, 2));
    }
    res.setHeader('Content-Type', 'application/x-ndjson');
    res.setHeader('Content-Disposition', `attachment; filename="audit-${ws}.ndjson"`);
    res.send(rows.map((e) => JSON.stringify(e)).join('\n') + (rows.length ? '\n' : ''));
  }));

  return router;
}

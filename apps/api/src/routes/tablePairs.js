// routes/tablePairs.js
// A "table pair" is the unit of verification: a source descriptor, a target
// descriptor, the key columns that join them, and optional rules (column types,
// tolerances, thresholds). Configs are validated on the way in and redacted on
// the way out (publicTablePair) so credentials never echo back. Uses the
// request-scoped, workspace-isolated store (req.store).
//
// Each route is gated by an RBAC permission via `guard(...)` (a no-op when auth
// is off, so open-mode behaviour is unchanged).

import { Router } from 'express';
import { publicTablePair } from '../store.js';
import { asyncHandler, httpError, validateDescriptor } from './_helpers.js';

export function tablePairsRouter({ guard } = {}) {
  // mergeParams so :projectId from the parent mount is visible here.
  const router = Router({ mergeParams: true });
  const allow = guard || (() => (req, res, next) => next());

  // POST /api/projects/:projectId/table-pairs
  router.post('/projects/:projectId/table-pairs', allow('tablePair:create'), asyncHandler(async (req, res) => {
    const project = await req.store.getProject(req.params.projectId);
    if (!project) throw httpError(404, `Project not found: ${req.params.projectId}`);

    const { name, source, target, keyColumns, rules } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) {
      throw httpError(400, 'A table-pair "name" is required.');
    }
    const cleanSource = validateDescriptor(source, 'source');
    const cleanTarget = validateDescriptor(target, 'target');

    if (keyColumns != null && !Array.isArray(keyColumns)) {
      throw httpError(400, '"keyColumns" must be an array of column names.');
    }
    if (rules != null && (typeof rules !== 'object' || Array.isArray(rules))) {
      throw httpError(400, '"rules" must be an object.');
    }

    const tp = await req.store.createTablePair(project.id, {
      name: name.trim(),
      source: cleanSource,
      target: cleanTarget,
      keyColumns: keyColumns || [],
      rules: rules || {},
    });
    res.status(201).json(publicTablePair(tp));
  }));

  // GET /api/projects/:projectId/table-pairs
  router.get('/projects/:projectId/table-pairs', allow('tablePair:read'), asyncHandler(async (req, res) => {
    const project = await req.store.getProject(req.params.projectId);
    if (!project) throw httpError(404, `Project not found: ${req.params.projectId}`);
    res.json((await req.store.listTablePairs(project.id)).map(publicTablePair));
  }));

  return router;
}

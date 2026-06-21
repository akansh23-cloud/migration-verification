// routes/workspaces.js
// A small read endpoint to fetch a workspace by id directly (clients select a
// workspace by sending its id in the X-Workspace-Id header on data requests).
// Mounted on the BASE store, before the workspace middleware.

import { Router } from 'express';
import { publicWorkspace } from '../store.js';
import { asyncHandler, httpError } from './_helpers.js';

export function workspacesRouter(store) {
  const router = Router();

  // GET /api/workspaces/:id
  router.get('/workspaces/:id', asyncHandler(async (req, res) => {
    const ws = await store.getWorkspace(req.params.id);
    if (!ws) throw httpError(404, `Workspace not found: ${req.params.id}`);
    res.json(publicWorkspace(ws));
  }));

  return router;
}

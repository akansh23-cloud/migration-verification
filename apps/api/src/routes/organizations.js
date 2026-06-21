// routes/organizations.js
// Tenancy admin: create and list organizations, and the workspaces inside them.
// These endpoints operate on the BASE store (they are mounted BEFORE the
// workspace middleware) because they manage the tenant boundary itself rather
// than data within a single workspace. Every project/run/finding/profile lives
// under exactly one workspace, and a workspace lives under one organization.

import { Router } from 'express';
import { publicOrganization, publicWorkspace } from '../store.js';
import { asyncHandler, httpError } from './_helpers.js';
import { authEnabled } from '../auth/middleware.js';

export function organizationsRouter(store, opts = {}) {
  const router = Router();
  const enabled = authEnabled(opts);

  // POST /api/organizations  { name }
  router.post('/organizations', asyncHandler(async (req, res) => {
    const { name } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) {
      throw httpError(400, 'An organization "name" (non-empty string) is required.');
    }
    const org = await store.createOrganization({ name: name.trim() });
    res.status(201).json(publicOrganization(org));
  }));

  // GET /api/organizations
  router.get('/organizations', asyncHandler(async (_req, res) => {
    res.json((await store.listOrganizations()).map(publicOrganization));
  }));

  // GET /api/organizations/:orgId
  router.get('/organizations/:orgId', asyncHandler(async (req, res) => {
    const org = await store.getOrganization(req.params.orgId);
    if (!org) throw httpError(404, `Organization not found: ${req.params.orgId}`);
    res.json(publicOrganization(org));
  }));

  // POST /api/organizations/:orgId/workspaces  { name }
  router.post('/organizations/:orgId/workspaces', asyncHandler(async (req, res) => {
    const org = await store.getOrganization(req.params.orgId);
    if (!org) throw httpError(404, `Organization not found: ${req.params.orgId}`);
    const { name } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) {
      throw httpError(400, 'A workspace "name" (non-empty string) is required.');
    }
    const ws = await store.createWorkspace(org.id, { name: name.trim() });
    // Bootstrap the membership chain: with auth ON the creator becomes the
    // workspace's first owner, so a freshly created workspace is reachable by
    // exactly the principal who made it (and no one else) until they invite
    // others. With auth OFF there is no principal and nothing to grant.
    if (enabled && req.principal?.user) {
      await store.upsertMembership({ userId: req.principal.user.id, workspaceId: ws.id, role: 'owner' });
    }
    res.status(201).json(publicWorkspace(ws));
  }));

  // GET /api/organizations/:orgId/workspaces
  router.get('/organizations/:orgId/workspaces', asyncHandler(async (req, res) => {
    const org = await store.getOrganization(req.params.orgId);
    if (!org) throw httpError(404, `Organization not found: ${req.params.orgId}`);
    res.json((await store.listWorkspaces(org.id)).map(publicWorkspace));
  }));

  return router;
}

// routes/projects.js
// CRUD-lite for projects: create, list, fetch one. A project is just a named
// container for table pairs and their runs. The store is the request-scoped,
// workspace-isolated handle set by the tenancy middleware (req.store).
//
// Each route is gated by an RBAC permission via `guard(...)` (a no-op when auth
// is off, so open-mode behaviour is unchanged).

import { Router } from 'express';
import { publicProject } from '../store.js';
import { asyncHandler, httpError } from './_helpers.js';

export function projectsRouter({ guard } = {}) {
  const router = Router();
  const allow = guard || (() => (req, res, next) => next());

  // POST /api/projects
  router.post('/projects', allow('project:create'), asyncHandler(async (req, res) => {
    const { name, description } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) {
      throw httpError(400, 'A project "name" (non-empty string) is required.');
    }
    const project = await req.store.createProject({
      name: name.trim(),
      description: description?.trim?.() || null,
    });
    res.status(201).json(publicProject(project));
  }));

  // GET /api/projects
  router.get('/projects', allow('project:read'), asyncHandler(async (req, res) => {
    res.json((await req.store.listProjects()).map(publicProject));
  }));

  // GET /api/projects/:id
  router.get('/projects/:id', allow('project:read'), asyncHandler(async (req, res) => {
    const project = await req.store.getProject(req.params.id);
    if (!project) throw httpError(404, `Project not found: ${req.params.id}`);
    res.json(publicProject(project));
  }));

  return router;
}

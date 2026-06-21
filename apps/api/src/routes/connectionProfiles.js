// routes/connectionProfiles.js
// Connection profiles hold the credentials for a live warehouse. Secrets are
// envelope-encrypted at rest by the store; every response here is redacted
// (publicConnectionProfile), so a token is never echoed back. All access goes
// through req.store, so a profile is only ever visible within its workspace.
//
// Each route is gated by an RBAC permission via `guard(...)` (a no-op when auth
// is off, so open-mode behaviour is unchanged).

import { Router } from 'express';
import { publicConnectionProfile } from '../store.js';
import { asyncHandler, httpError } from './_helpers.js';
import { actorFromReq, AUDIT_ACTIONS } from '../audit.js';
import { LIVE_TYPES } from '@map/shared';

const LIVE = new Set((LIVE_TYPES || ['snowflake', 'databricks']).map((t) => String(t).toLowerCase()));

export function connectionProfilesRouter({ guard } = {}) {
  const router = Router();
  const allow = guard || (() => (req, res, next) => next());

  // POST /api/connection-profiles  { name, type, config }
  router.post('/connection-profiles', allow('connectionProfile:create'), asyncHandler(async (req, res) => {
    const { name, type, config } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) throw httpError(400, 'A "name" is required.');
    const t = String(type || '').toLowerCase();
    if (!LIVE.has(t)) throw httpError(400, `"type" must be one of: ${[...LIVE].join(', ')}`, { supported: [...LIVE] });
    if (config != null && (typeof config !== 'object' || Array.isArray(config))) {
      throw httpError(400, '"config" must be an object of connection fields.');
    }
    const profile = await req.store.createConnectionProfile({ name: name.trim(), type: t, config: config || {} });
    // Audit: creating a connection profile introduces credentials for a live
    // warehouse — a security-relevant action. Recorded (fail-closed) as part of
    // the create; the secret itself never enters the trail, only type + name.
    await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.CONNECTION_PROFILE_CREATED,
      targetType: 'connection_profile',
      targetId: profile.id,
      metadata: { type: profile.type, name: profile.name },
    });
    res.status(201).json(publicConnectionProfile(profile));
  }));

  // GET /api/connection-profiles
  router.get('/connection-profiles', allow('connectionProfile:read'), asyncHandler(async (req, res) => {
    res.json((await req.store.listConnectionProfiles()).map(publicConnectionProfile));
  }));

  // GET /api/connection-profiles/:id
  router.get('/connection-profiles/:id', allow('connectionProfile:read'), asyncHandler(async (req, res) => {
    const row = await req.store.getConnectionProfile(req.params.id);
    if (!row) throw httpError(404, `Connection profile not found: ${req.params.id}`);
    res.json(publicConnectionProfile(row));
  }));

  return router;
}

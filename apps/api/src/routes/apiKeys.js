// routes/api-keys.js
// Scoped, revocable API keys for non-interactive callers (CI, SCIM clients). A
// key is workspace-bound and authorizes by an EXPLICIT scope set — never by a
// role. The raw key is returned exactly once at creation and never stored (only
// its sha256). Managing keys requires `apikey:manage` (owner / admin). Create +
// revoke are recorded in the immutable audit log.

import { Router } from 'express';
import { publicApiKey } from '../store.js';
import { asyncHandler, httpError } from './_helpers.js';
import { actorFromReq, AUDIT_ACTIONS } from '../audit.js';
import { generateApiKey } from '../apikeys.js';
import { PERMISSIONS } from '../auth/roles.js';

// A key may be granted any permission EXCEPT the ones that would let it escalate
// or mint more credentials — defense in depth for automation tokens.
const NON_GRANTABLE = new Set(['apikey:manage', 'workspace:manage', 'member:manage']);
const GRANTABLE = new Set(PERMISSIONS.filter((p) => !NON_GRANTABLE.has(p)));

export function apiKeysRouter({ guard } = {}) {
  const router = Router();
  const allow = guard || (() => (req, res, next) => next());

  // POST /api/api-keys  { name, scopes: [permission, ...] }
  router.post('/api-keys', allow('apikey:manage'), asyncHandler(async (req, res) => {
    const { name, scopes } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) throw httpError(400, 'A "name" is required.');
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw httpError(400, '"scopes" must be a non-empty array of permissions.');
    }
    const bad = scopes.filter((s) => !GRANTABLE.has(s));
    if (bad.length) throw httpError(400, `Unknown or non-grantable scopes: ${bad.join(', ')}`, { grantable: [...GRANTABLE] });
    const uniqueScopes = [...new Set(scopes)];

    const { token, keyHash, prefix } = generateApiKey();
    const created = await req.store.createApiKey({
      name: name.trim(), prefix, keyHash, scopes: uniqueScopes,
      createdBy: actorFromReq(req).actorSubject,
    });
    await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.API_KEY_CREATED,
      targetType: 'api_key', targetId: created.id,
      metadata: { name: created.name, scopes: uniqueScopes, prefix },
    });
    // The raw key travels to the client EXACTLY ONCE, here.
    res.status(201).json(publicApiKey(created, token));
  }));

  // GET /api/api-keys  — list (redacted; never the key or its hash)
  router.get('/api-keys', allow('apikey:manage'), asyncHandler(async (req, res) => {
    res.json((await req.store.listApiKeys()).map((r) => publicApiKey(r)));
  }));

  // DELETE /api/api-keys/:id  — revoke (idempotent)
  router.delete('/api-keys/:id', allow('apikey:manage'), asyncHandler(async (req, res) => {
    const existing = await req.store.getApiKey(req.params.id);
    if (!existing) throw httpError(404, `API key not found: ${req.params.id}`);
    const revoked = await req.store.revokeApiKey(req.params.id);
    await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.API_KEY_REVOKED,
      targetType: 'api_key', targetId: req.params.id,
      metadata: { name: existing.name },
    });
    res.json(publicApiKey(revoked));
  }));

  return router;
}

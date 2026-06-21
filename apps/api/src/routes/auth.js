// routes/auth.js
// The identity surface: sign in via OIDC or SAML (verify the IdP assertion,
// find-or-create the user, mint a revocable session token), inspect the current
// principal, and sign out. Plus admin: configure an organization's identity
// providers and manage a workspace's members (the RBAC edge).
//
// Sign-in verifies the assertion against a STORED identity-provider config, so
// the issuer/audience/key the API trusts are administrator-controlled, not taken
// from the request. A successful sign-in returns a bearer token; every
// subsequent data request carries it as `Authorization: Bearer <token>`.
//
// None of this is in the verification path — it only establishes and checks
// identity. The deterministic engine, counts, hashes, and evidence are untouched.

import { Router } from 'express';
import {
  publicUser, publicIdentityProvider, publicMembership, publicWorkspace,
} from '../store.js';
import { asyncHandler, httpError } from './_helpers.js';
import { verifyOidcIdToken, AuthError } from '../auth/oidc.js';
import { verifySamlResponse } from '../auth/saml.js';
import { mintToken, sessionTtlSeconds } from '../auth/sessions.js';
import { requireUser as requireUserMw, authEnabled } from '../auth/middleware.js';
import { ROLES, isRole, canAssignRole, can } from '../auth/roles.js';
import { actorFromReq, AUDIT_ACTIONS } from '../audit.js';

// Find a usable identity provider for an organization by id or by protocol.
async function resolveProvider(store, { organizationId, providerId, protocol }) {
  if (providerId) {
    const idp = await store.getIdentityProvider(providerId);
    if (idp && (!organizationId || idp.organization_id === organizationId)) return idp;
    return null;
  }
  if (organizationId) {
    const all = await store.listIdentityProviders(organizationId);
    return all.find((p) => p.protocol === protocol) || null;
  }
  return null;
}

// Mint a session for a user and return the token + expiry.
async function startSession(store, user) {
  const { sessionId, token, tokenHash } = mintToken();
  const expiresAt = new Date(Date.now() + sessionTtlSeconds() * 1000).toISOString();
  await store.createSession({ id: sessionId, userId: user.id, tokenHash, expiresAt });
  return { token, expiresAt };
}

export function authRouter(store, opts = {}) {
  const router = Router();
  const enabled = authEnabled(opts);
  const requireUser = requireUserMw(store, opts);

  // ---- OIDC sign-in: body { organizationId|providerId, idToken } ----
  router.post('/auth/oidc/callback', asyncHandler(async (req, res) => {
    const { organizationId, providerId, idToken } = req.body || {};
    if (!idToken) throw httpError(400, 'An "idToken" (OIDC ID token) is required.');
    const idp = await resolveProvider(store, { organizationId, providerId, protocol: 'oidc' });
    if (!idp) throw httpError(404, 'No OIDC identity provider is configured for this organization.');

    const cfg = JSON.parse(idp.config_json || '{}');
    let identity;
    try { identity = verifyOidcIdToken(idToken, cfg); }
    catch (e) { throw httpError(401, e instanceof AuthError ? e.message : 'OIDC verification failed.'); }

    const user = await store.upsertUserBySubject({
      subject: identity.subject, email: identity.email, name: identity.name,
    });
    const { token, expiresAt } = await startSession(store, user);
    res.status(201).json({ token, tokenType: 'Bearer', expiresAt, user: publicUser(user) });
  }));

  // ---- SAML sign-in: body { organizationId|providerId, samlResponse (base64) } ----
  router.post('/auth/saml/callback', asyncHandler(async (req, res) => {
    const { organizationId, providerId, samlResponse } = req.body || {};
    if (!samlResponse) throw httpError(400, 'A "samlResponse" (base64-encoded) is required.');
    const idp = await resolveProvider(store, { organizationId, providerId, protocol: 'saml' });
    if (!idp) throw httpError(404, 'No SAML identity provider is configured for this organization.');

    const cfg = JSON.parse(idp.config_json || '{}');
    let xml;
    try { xml = Buffer.from(String(samlResponse), 'base64').toString('utf8'); }
    catch { throw httpError(400, 'samlResponse must be base64-encoded XML.'); }

    let identity;
    try { identity = verifySamlResponse(xml, cfg); }
    catch (e) { throw httpError(401, e instanceof AuthError ? e.message : 'SAML verification failed.'); }

    const user = await store.upsertUserBySubject({
      subject: identity.subject, email: identity.email, name: identity.name,
    });
    const { token, expiresAt } = await startSession(store, user);
    res.status(201).json({ token, tokenType: 'Bearer', expiresAt, user: publicUser(user) });
  }));

  // ---- who am I: current principal + their workspace memberships ----
  router.get('/auth/me', requireUser, asyncHandler(async (req, res) => {
    if (!enabled) {
      // Open mode: there is no principal. Be explicit rather than 401 so a
      // client can detect the mode.
      return res.json({ authenticated: false, authEnabled: false });
    }
    // An API-key principal has no user/memberships — report it as such.
    if (req.principal.apiKey) {
      const k = req.principal.apiKey;
      return res.json({
        authenticated: true, authEnabled: true, principalType: 'apiKey',
        apiKey: { id: k.id, name: k.name, prefix: k.prefix, workspaceId: k.workspace_id, scopes: [...req.principal.scopes] },
      });
    }
    const memberships = await store.listMembershipsForUser(req.principal.user.id);
    res.json({
      authenticated: true,
      authEnabled: true,
      user: publicUser(req.principal.user),
      memberships: memberships.map(publicMembership),
    });
  }));

  // ---- sign out: revoke the current session ----
  router.post('/auth/logout', requireUser, asyncHandler(async (req, res) => {
    if (!enabled) return res.json({ ok: true, authEnabled: false });
    if (!req.principal.session) {
      throw httpError(400, 'API keys are not sessions; revoke them via DELETE /api/api-keys/:id.');
    }
    await store.revokeSession(req.principal.session.id);
    res.json({ ok: true });
  }));

  // ---- admin: configure an organization's identity providers ----
  // body { name, protocol: 'oidc'|'saml', config: {...} }
  //
  // BOOTSTRAP SEAM. Like creating an organization/workspace, wiring an org's
  // first identity provider is a tenant-provisioning step that necessarily
  // precedes anyone holding a token (you cannot sign in until an IdP exists).
  // In this MVP it is therefore open — the same trust level as org creation —
  // rather than gated by a not-yet-existent platform-admin credential. Note this
  // does NOT weaken data access: every workspace-scoped route is fully RBAC-
  // gated. Hardening this to a platform-admin credential is a later step.
  router.post('/organizations/:orgId/identity-providers', asyncHandler(async (req, res) => {
    const org = await store.getOrganization(req.params.orgId);
    if (!org) throw httpError(404, `Organization not found: ${req.params.orgId}`);
    const { name, protocol, config } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) throw httpError(400, 'A provider "name" is required.');
    const proto = String(protocol || '').toLowerCase();
    if (proto !== 'oidc' && proto !== 'saml') throw httpError(400, '"protocol" must be "oidc" or "saml".');
    if (config != null && (typeof config !== 'object' || Array.isArray(config))) {
      throw httpError(400, '"config" must be an object.');
    }
    const idp = await store.createIdentityProvider(org.id, { name: name.trim(), protocol: proto, config: config || {} });
    res.status(201).json(publicIdentityProvider(idp));
  }));

  router.get('/organizations/:orgId/identity-providers', asyncHandler(async (req, res) => {
    const org = await store.getOrganization(req.params.orgId);
    if (!org) throw httpError(404, `Organization not found: ${req.params.orgId}`);
    res.json((await store.listIdentityProviders(org.id)).map(publicIdentityProvider));
  }));

  // ---- admin: workspace membership management (the RBAC edge) ----
  // These are workspace-scoped admin actions, but they run on the BASE store
  // (membership is cross-cutting). When auth is ON we enforce that the actor is
  // a member with member:manage and may assign the requested role; when OFF
  // they are open (parallel to the rest of open mode).
  async function actorRoleInWorkspace(req, workspaceId) {
    if (!enabled) return 'owner'; // open mode: treat as fully privileged
    const uid = req.principal?.user?.id;
    if (!uid) return null; // e.g. an API-key principal cannot manage members here
    return store.getMembershipRole(uid, workspaceId);
  }

  // POST /api/workspaces/:wsId/members  { subject, email?, name?, role }
  router.post('/workspaces/:wsId/members', requireUser, asyncHandler(async (req, res) => {
    const ws = await store.getWorkspace(req.params.wsId);
    const actorRole = ws ? await actorRoleInWorkspace(req, ws.id) : null;
    // Hide existence from non-members.
    if (!ws || (enabled && !actorRole)) throw httpError(404, `Workspace not found: ${req.params.wsId}`);
    if (enabled && !can(actorRole, 'member:manage')) {
      throw httpError(403, 'Your role does not permit managing members.', { requiredPermission: 'member:manage' });
    }

    const { subject, email, name, role } = req.body || {};
    if (!subject || typeof subject !== 'string' || !subject.trim()) {
      throw httpError(400, 'A "subject" (the IdP subject of the user) is required.');
    }
    if (!isRole(role)) throw httpError(400, `"role" must be one of: ${ROLES.join(', ')}`, { roles: ROLES });
    if (enabled && !canAssignRole(actorRole, role)) {
      throw httpError(403, `Your role (${actorRole}) cannot assign the role "${role}".`);
    }

    const user = await store.upsertUserBySubject({
      subject: subject.trim(), email: email ?? null, name: name ?? null,
    });
    const membership = await store.upsertMembership({ userId: user.id, workspaceId: ws.id, role });
    // Audit (the RBAC edge): record WHO granted WHICH role to WHOM. These admin
    // routes run on the BASE store (before resolveWorkspace), so we append to the
    // target workspace's chain explicitly. Fail-closed (awaited).
    await store.forWorkspace(ws.id).appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.MEMBER_ADDED,
      targetType: 'user',
      targetId: user.id,
      metadata: { role, targetSubject: subject.trim() },
    });
    res.status(201).json(publicMembership({ ...membership, user_subject: user.subject, user_email: user.email, user_name: user.name }));
  }));

  // GET /api/workspaces/:wsId/members
  router.get('/workspaces/:wsId/members', requireUser, asyncHandler(async (req, res) => {
    const ws = await store.getWorkspace(req.params.wsId);
    const actorRole = ws ? await actorRoleInWorkspace(req, ws.id) : null;
    if (!ws || (enabled && !actorRole)) throw httpError(404, `Workspace not found: ${req.params.wsId}`);
    if (enabled && !can(actorRole, 'member:read')) {
      throw httpError(403, 'Your role does not permit reading members.', { requiredPermission: 'member:read' });
    }
    res.json((await store.listMembershipsForWorkspace(ws.id)).map(publicMembership));
  }));

  // DELETE /api/workspaces/:wsId/members/:subject
  router.delete('/workspaces/:wsId/members/:subject', requireUser, asyncHandler(async (req, res) => {
    const ws = await store.getWorkspace(req.params.wsId);
    const actorRole = ws ? await actorRoleInWorkspace(req, ws.id) : null;
    if (!ws || (enabled && !actorRole)) throw httpError(404, `Workspace not found: ${req.params.wsId}`);
    if (enabled && !can(actorRole, 'member:manage')) {
      throw httpError(403, 'Your role does not permit managing members.', { requiredPermission: 'member:manage' });
    }
    const target = await store.getUserBySubject(req.params.subject);
    if (!target) throw httpError(404, 'No such member.');
    const targetRole = await store.getMembershipRole(target.id, ws.id);
    if (!targetRole) throw httpError(404, 'No such member.');
    // Never strand a workspace without an owner.
    if (targetRole === 'owner' && (await store.countWorkspaceOwners(ws.id)) <= 1) {
      throw httpError(409, 'Cannot remove the last owner of a workspace.');
    }
    // An admin may not remove someone with a role at/above their own.
    if (enabled && !canAssignRole(actorRole, targetRole)) {
      throw httpError(403, `Your role (${actorRole}) cannot remove a "${targetRole}".`);
    }
    await store.removeMembership(target.id, ws.id);
    // Audit: record the revocation (who removed whom, and the role they held).
    await store.forWorkspace(ws.id).appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.MEMBER_REMOVED,
      targetType: 'user',
      targetId: target.id,
      metadata: { role: targetRole, targetSubject: req.params.subject },
    });
    res.json({ ok: true });
  }));

  return router;
}

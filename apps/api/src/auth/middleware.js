// auth/middleware.js
// The API-layer enforcement point for authentication + RBAC. The pieces:
//
//   attachPrincipal(store, opts) — OPTIONAL auth: if a Bearer token is present
//                                  and valid, set req.principal; if absent, do
//                                  nothing (so sign-in routes that MINT tokens
//                                  are reachable). A present-but-invalid token is
//                                  still rejected. No-op entirely when auth off.
//   requireUser(store, opts)     — REQUIRE a principal (401 if none). Used on
//                                  routes that must have an identity.
//   resolveWorkspace(store,opts) — pick the request's workspace and attach a
//                                  workspace-scoped store (req.store) + the
//                                  principal's role in it (req.role). When auth
//                                  is ON the workspace must be one the principal
//                                  is a member of (the X-Workspace-Id header is
//                                  no longer trusted on its own); when OFF, the
//                                  prior header behaviour is preserved exactly.
//   requirePermission(action)    — guard a data route by req.role via the RBAC
//                                  matrix. No-op when auth is off.
//
// Determinism note: none of this can touch a count, hash, verdict, or evidence
// object. It only decides who is calling and whether they may. When auth is OFF
// (no MAP_AUTH_SECRET / MAP_AUTH_REQUIRED) every check degrades to the existing
// open behaviour, so all current clients and tests are unaffected.

import { httpError, asyncHandler } from '../routes/_helpers.js';
import { can } from './roles.js';
import { parseToken, bearerFromHeader } from './sessions.js';
import { looksLikeApiKey, hashApiKey } from '../apikeys.js';
import { AuthError } from './oidc.js';
import { AUTH_ENABLED, DEFAULT_WORKSPACE_ID } from '../config.js';

const WORKSPACE_HEADER = 'x-workspace-id';

// Is authentication active for this app? Resolved from config by default but
// overridable per-app (tests construct servers in both modes).
export function authEnabled(opts = {}) {
  return opts.authEnabled ?? AUTH_ENABLED;
}

// Resolve a presented Bearer token to a live (non-revoked, unexpired) session +
// user, or throw AuthError/HttpError. Returns null only when NO token is given.
async function principalFromRequest(store, req) {
  const token = bearerFromHeader(req.headers['authorization']);
  if (!token) return null;

  // API-key path: a distinct `mapk_` prefix, validated by hash lookup (no HMAC
  // scheme). The key carries its own workspace + scope set; there is no user or
  // session. We branch BEFORE parseToken because an API key is not a 3-part
  // signed session token and would otherwise be rejected as malformed.
  if (looksLikeApiKey(token)) {
    const apiKey = await store.getApiKeyByHash(hashApiKey(token));
    if (!apiKey) throw httpError(401, 'API key not found or invalid.');
    if (apiKey.revoked_at) throw httpError(401, 'API key has been revoked.');
    try { await store.touchApiKey(apiKey.id); } catch { /* last-used is best-effort */ }
    let scopes = [];
    try { scopes = JSON.parse(apiKey.scopes_json) || []; } catch { scopes = []; }
    return { apiKey, scopes: new Set(scopes) };
  }

  let parsed;
  try { parsed = parseToken(token); }
  catch (e) { throw httpError(401, e instanceof AuthError ? e.message : 'Invalid token.'); }

  const session = await store.getSessionByTokenHash(parsed.tokenHash);
  if (!session) throw httpError(401, 'Session not found or token is invalid.');
  if (session.revoked_at) throw httpError(401, 'Session has been revoked.');
  if (Date.parse(session.expires_at) <= Date.now()) throw httpError(401, 'Session has expired.');

  const user = await store.getUser(session.user_id);
  if (!user) throw httpError(401, 'Session principal no longer exists.');
  return { user, session };
}

// Middleware: OPTIONALLY attach req.principal. Never rejects a missing token
// (so /auth/*/callback can issue one); rejects a malformed/invalid one. No-op
// when auth is off.
export function attachPrincipal(store, opts = {}) {
  const enabled = authEnabled(opts);
  return asyncHandler(async (req, _res, next) => {
    if (!enabled) return next();
    const p = await principalFromRequest(store, req);
    if (p) req.principal = p;
    next();
  });
}

// Middleware: REQUIRE an authenticated principal (depends on attachPrincipal
// having run, or resolves one itself). 401 when auth is on and none present.
export function requireUser(store, opts = {}) {
  const enabled = authEnabled(opts);
  return asyncHandler(async (req, _res, next) => {
    if (!enabled) return next();
    if (!req.principal) req.principal = await principalFromRequest(store, req);
    if (!req.principal) throw httpError(401, 'Authentication required: supply a Bearer token.');
    next();
  });
}

// Middleware: select the workspace and attach req.store (scoped) + req.role.
//
//   auth OFF — exactly as before: X-Workspace-Id (default if absent); unknown
//              id -> 404. req.role stays undefined and permission guards no-op.
//   auth ON  — the principal must be authenticated, the workspace must be
//              supplied, AND the principal must be a member. A non-member (or
//              unknown workspace) is indistinguishable from "not found" -> 404,
//              so the API never reveals another tenant's existence. req.role is
//              the membership role, which drives RBAC.
export function resolveWorkspace(store, opts = {}) {
  const enabled = authEnabled(opts);
  return asyncHandler(async (req, _res, next) => {
    const headerId = (req.headers[WORKSPACE_HEADER] || '').toString().trim();

    if (!enabled) {
      const wsId = headerId || DEFAULT_WORKSPACE_ID;
      const ws = await store.getWorkspace(wsId);
      if (!ws) throw httpError(404, `Workspace not found: ${wsId}`);
      req.workspace = ws;
      req.store = store.forWorkspace(ws.id);
      return next();
    }

    // auth ON: an identity is required to reach any workspace data.
    if (!req.principal) throw httpError(401, 'Authentication required: supply a Bearer token.');

    // API-key principal: the key is already bound to a workspace, so that is the
    // workspace (no membership lookup, no implicit default). A SCIM client or CI
    // caller need not send X-Workspace-Id; if it does, it must match the key's
    // workspace. Authorization is by the key's scopes (see requirePermission).
    if (req.principal.apiKey) {
      const ws = await store.getWorkspace(req.principal.apiKey.workspace_id);
      if (!ws) throw httpError(404, 'Workspace not found.');
      if (headerId && headerId !== ws.id) throw httpError(404, `Workspace not found: ${headerId}`);
      req.workspace = ws;
      req.apiKeyScopes = req.principal.scopes;
      req.store = store.forWorkspace(ws.id);
      return next();
    }

    // A workspace must be named explicitly (no implicit default — the default
    // workspace is just another workspace you must be a member of).
    if (!headerId) throw httpError(400, 'X-Workspace-Id header is required.');
    const ws = await store.getWorkspace(headerId);
    // Membership is the gate. If the workspace doesn't exist OR the principal
    // isn't a member, answer 404 either way (don't leak existence).
    const role = ws ? await store.getMembershipRole(req.principal.user.id, ws.id) : null;
    if (!ws || !role) throw httpError(404, `Workspace not found: ${headerId}`);
    req.workspace = ws;
    req.role = role;
    req.store = store.forWorkspace(ws.id);
    next();
  });
}

// Guard a data route by an RBAC action. No-op when auth is off (open mode).
export function requirePermission(action, opts = {}) {
  const enabled = authEnabled(opts);
  return (req, _res, next) => {
    if (!enabled) return next();
    // API-key principal: authorize by the key's explicit scope set, not a role.
    if (req.apiKeyScopes) {
      if (!req.apiKeyScopes.has(action)) {
        return next(httpError(403, `This API key's scope does not permit this action (${action}).`, {
          requiredPermission: action,
        }));
      }
      return next();
    }
    if (!req.role || !can(req.role, action)) {
      return next(httpError(403, `Your role does not permit this action (${action}).`, {
        requiredPermission: action,
        role: req.role || null,
      }));
    }
    next();
  };
}

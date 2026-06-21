// server.js
// Express app factory. Takes an already-open BASE store (workspace-agnostic) so
// tests can inject an in-memory database and exercise the real routes without
// touching disk.
//
// Multi-tenancy: organizations contain workspaces, and every project, table
// pair, run, finding, and connection profile is scoped to exactly one
// workspace. The tenancy middleware resolves the request's workspace to a
// workspace-scoped store (req.store) BEFORE any data route runs, so no handler
// can read or write across the tenant boundary.
//
// Authentication + RBAC (opt-in via MAP_AUTH_SECRET / MAP_AUTH_REQUIRED):
//   - OFF (default): the workspace is selected by the X-Workspace-Id header
//     (default workspace when absent) and no permission checks run — so every
//     existing client, the demo, and the prior tests behave exactly as before.
//   - ON: every data request must carry a Bearer token (minted by SSO via
//     OIDC/SAML); the workspace is derived from the principal's memberships (the
//     header alone is no longer trusted), and each route is gated by the
//     principal's role through the RBAC matrix.
//
// Determinism is untouched either way: identity/authz decide WHO may call and
// WHAT they may do; they never read or alter a count, hash, verdict, or
// evidence object.
//
// CORS is intentionally permissive for localhost only — this is a laptop MVP.

import express from 'express';
import { HttpError, asyncHandler } from './routes/_helpers.js';
import { healthRouter } from './routes/health.js';
import { organizationsRouter } from './routes/organizations.js';
import { workspacesRouter } from './routes/workspaces.js';
import { authRouter } from './routes/auth.js';
import { projectsRouter } from './routes/projects.js';
import { tablePairsRouter } from './routes/tablePairs.js';
import { connectionProfilesRouter } from './routes/connectionProfiles.js';
import { runsRouter } from './routes/runs.js';
import { auditRouter } from './routes/audit.js';
import { apiKeysRouter } from './routes/apiKeys.js';
import { controlsRouter } from './routes/controls.js';
import { schedulesRouter } from './routes/schedules.js';
import { webhooksRouter } from './routes/webhooks.js';
import { scimRouter } from './routes/scim.js';
import { getPublicKeyInfo } from './signing.js';
import {
  attachPrincipal, resolveWorkspace, requirePermission, authEnabled,
} from './auth/middleware.js';
import { CORS_ALLOW_ALL, CORS_ORIGINS, HSTS_ENABLED, HSTS_MAX_AGE, CUTOVER_REQUIRED_SIGNOFFS } from './config.js';

/**
 * @param {object} store  base (workspace-agnostic) store
 * @param {object} [options]
 * @param {boolean} [options.authEnabled]  force auth on/off (default: from config)
 */
export function createServer(store, options = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const enabled = authEnabled(options);
  // A small per-route guard factory bound to this app's auth mode.
  const guard = (action) => requirePermission(action, options);

  // Security headers + CORS. CORS defaults to open (dev/demo); set
  // MAP_CORS_ORIGINS to lock it to an allow-list in production. The security
  // headers are always safe to send and add no dependency. (Tests may override
  // the allow-list via options.corsOrigins / options.corsAllowAll.)
  const corsAllowAll = options.corsAllowAll ?? CORS_ALLOW_ALL;
  const corsOrigins = new Set(options.corsOrigins ?? CORS_ORIGINS);
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    // Reflect an allowed origin; when locked, omit ACAO for disallowed origins
    // so the browser blocks the cross-origin response. Same-origin / non-browser
    // callers (no Origin header) are unaffected either way.
    if (corsAllowAll) {
      res.setHeader('Access-Control-Allow-Origin', origin || '*');
    } else if (origin && corsOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Workspace-Id, Authorization');
    // Conservative, dependency-free security headers. This is a JSON API with no
    // HTML surface, so a tight default is safe.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (HSTS_ENABLED) {
      res.setHeader('Strict-Transport-Security', `max-age=${HSTS_MAX_AGE}; includeSubDomains`);
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  // Liveness needs neither auth nor a workspace.
  app.use('/api', healthRouter(store));

  // The evidence-signing PUBLIC material. Returns the ACTIVE public key plus the
  // full published keyset (keyId -> publicKey), so an auditor can verify ANY
  // historical bundle offline by its stamped keyId — across key rotations (see
  // the engine's verify-evidence CLI --pubkeys). Public material only — no auth,
  // no workspace, and never any private key.
  app.get('/api/signing-key', (_req, res) => res.json(getPublicKeyInfo()));

  // Authentication: OPTIONALLY resolve a Bearer token to req.principal (no-op
  // when auth is off; never blocks the sign-in callbacks, which mint tokens).
  // Mounted before the tenancy-admin + auth routes so workspace creation can
  // grant the creator ownership and member management can identify the actor.
  app.use('/api', attachPrincipal(store, options));

  // Identity surface: SSO sign-in (OIDC/SAML), me, logout, IdP config, members.
  app.use('/api', authRouter(store, options));

  // Tenancy admin (organizations / workspaces). On the BASE store, before the
  // workspace middleware: these define the boundary rather than living inside it.
  app.use('/api', organizationsRouter(store, options));
  app.use('/api', workspacesRouter(store));

  // Tenancy middleware: select the workspace + attach a workspace-scoped store
  // and (when auth is on) the principal's role in it. Unknown/forbidden -> 404.
  app.use('/api', resolveWorkspace(store, options));

  // Data routers — all read/write through req.store (workspace-isolated). Each
  // route is gated by an RBAC permission (no-op when auth is off).
  app.use('/api', projectsRouter({ guard }));
  app.use('/api', tablePairsRouter({ guard }));
  app.use('/api', connectionProfilesRouter({ guard }));
  // The cutover approval gate's required sign-offs are configurable per
  // deployment (MAP_CUTOVER_REQUIRED_SIGNOFFS); tests may override via options.
  app.use('/api', runsRouter({ guard, requiredSignoffs: options.cutoverRequiredSignoffs ?? CUTOVER_REQUIRED_SIGNOFFS }));
  // Read-only audit surface (query / verify / export). Mounted AFTER
  // resolveWorkspace because every route reads the workspace-scoped req.store;
  // there are no mutation routes here (the chain is append-only, written only by
  // the internal action handlers).
  app.use('/api', auditRouter({ guard }));

  // Scoped, revocable API keys for non-interactive callers (managed by
  // owner/admin; create + revoke audited). Mounted after resolveWorkspace so a
  // key is created in the workspace the managing user reached.
  app.use('/api', apiKeysRouter({ guard }));

  // Regulatory control mapping + the per-migration compliance pack export.
  app.use('/api', controlsRouter({ guard }));

  // Run scheduling (cron/interval) + per-table-pair run history. Schedules
  // enqueue runs onto the SAME worker queue; the deterministic engine is
  // untouched. Mounted after resolveWorkspace so every route reads req.store.
  app.use('/api', schedulesRouter({ guard }));

  // Outbound event bus: webhook subscriptions, the per-workspace reveal-exemplars
  // opt-in, and the append-only delivery log. Events are emitted by the worker on
  // terminal runs and signed with the F2 keyset; raw exemplars are masked unless
  // the workspace opts in.
  app.use('/api', webhooksRouter({ guard }));

  // SCIM 2.0 directory provisioning (users + role groups). Workspace-scoped via
  // req.store; the intended caller is a scim:manage-scoped API key (so a standard
  // SCIM client needs no custom header) or an owner/admin session.
  app.use('/api', scimRouter({ guard }));

  // 404 for unknown API routes.
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Central error handler. HttpError carries an intended status + details;
  // anything else is a 500 (its message is included to aid local debugging).
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message, ...(err.details ? { details: err.details } : {}) });
    }
    // Body-parser JSON errors arrive as SyntaxError with a status.
    if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
    console.error('[api] unhandled error:', err);
    res.status(500).json({ error: 'Internal server error', message: err?.message });
  });

  // expose for diagnostics/tests
  app.locals.authEnabled = enabled;
  return app;
}

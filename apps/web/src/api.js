// api.js — thin client over the platform API.
// Uses relative /api in dev (Vite proxies to the API). Set VITE_API_URL for a
// deployed API. Every helper returns parsed JSON or throws an Error carrying
// the server's message. Auth (bearer token) and the selected workspace
// (X-Workspace-Id) are attached from session.js on every request; a 401 clears
// the session so the app falls back to the sign-in screen.

import { authHeaders, getToken, clearSession } from './session.js';

const BASE = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '');

async function req(path, opts = {}) {
  const headers = {
    ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    ...authHeaders(),
    ...(opts.headers || {}),
  };
  const res = await fetch(BASE + path, { ...opts, headers });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    // An expired/invalid token: drop it so the SessionProvider routes to login.
    // (Don't clear on the sign-in callback itself, which legitimately 401s on a
    // bad assertion without us holding a valid session.)
    if (res.status === 401 && getToken() && !path.includes('/auth/')) clearSession();
    const message = data?.error || `Request failed (${res.status})`;
    const err = new Error(message);
    err.status = res.status;
    err.details = data?.details;
    throw err;
  }
  return data;
}

export const api = {
  health: () => req('/api/health'),

  // ---- identity / session ----
  me: () => req('/api/auth/me'),
  signInOidc: (body) => req('/api/auth/oidc/callback', { method: 'POST', body: JSON.stringify(body) }),
  signInSaml: (body) => req('/api/auth/saml/callback', { method: 'POST', body: JSON.stringify(body) }),
  signOut: () => req('/api/auth/logout', { method: 'POST' }),

  listProjects: () => req('/api/projects'),
  getProject: (id) => req(`/api/projects/${id}`),
  createProject: (body) => req('/api/projects', { method: 'POST', body: JSON.stringify(body) }),

  listTablePairs: (projectId) => req(`/api/projects/${projectId}/table-pairs`),
  createTablePair: (projectId, body) =>
    req(`/api/projects/${projectId}/table-pairs`, { method: 'POST', body: JSON.stringify(body) }),

  // Connection profiles (live warehouse credentials; secrets are redacted).
  listConnectionProfiles: () => req('/api/connection-profiles'),
  getConnectionProfile: (id) => req(`/api/connection-profiles/${id}`),
  createConnectionProfile: (body) =>
    req('/api/connection-profiles', { method: 'POST', body: JSON.stringify(body) }),

  listProjectRuns: (projectId) => req(`/api/projects/${projectId}/runs`),
  getRun: (id) => req(`/api/runs/${id}`),
  getFindings: (id) => req(`/api/runs/${id}/findings`),
  createRun: (tablePairId, body = {}) =>
    req(`/api/table-pairs/${tablePairId}/runs`, { method: 'POST', body: JSON.stringify(body) }),

  // Auditor portal: independently re-verify the evidence hash in the browser.
  verifyRun: (id) => req(`/api/runs/${id}/verify`),

  // Regulatory control mapping (migration <-> framework controls).
  listControls: (tablePairId) => req(`/api/table-pairs/${tablePairId}/controls`),
  addControl: (tablePairId, body) =>
    req(`/api/table-pairs/${tablePairId}/controls`, { method: 'POST', body: JSON.stringify(body) }),
  removeControl: (id) => req(`/api/controls/${id}`, { method: 'DELETE' }),

  // Direct artifact URLs (served by the API; honor VITE_API_URL in prod).
  reportUrl: (id) => `${BASE}/api/runs/${id}/report`,
  evidenceUrl: (id) => `${BASE}/api/runs/${id}/evidence`,
  signatureUrl: (id) => `${BASE}/api/runs/${id}/signature`,
  compliancePackUrl: (id) => `${BASE}/api/runs/${id}/compliance-pack`,
};

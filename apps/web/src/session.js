// session.js — client-side session state: the bearer token (minted by SSO) and
// the selected workspace. Persisted to localStorage so a reload stays signed in.
// api.js reads authHeaders() on every request; the SessionProvider subscribes so
// the UI re-renders when the token or workspace changes (including a 401, which
// clears the token).
//
// When the API runs with auth OFF (the dev/demo default) there is no token and
// the workspace falls back to the API's default — so the app works unchanged.

const TOKEN_KEY = 'map.token';
const WS_KEY = 'map.workspaceId';

function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function safeSet(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* ignore */ } }

let token = safeGet(TOKEN_KEY);
let workspaceId = safeGet(WS_KEY);
const listeners = new Set();
function emit() { for (const fn of listeners) fn(); }

export function getToken() { return token; }
export function getWorkspaceId() { return workspaceId; }

export function setToken(t) { token = t || null; safeSet(TOKEN_KEY, token); emit(); }
export function setWorkspaceId(w) { workspaceId = w || null; safeSet(WS_KEY, workspaceId); emit(); }
export function clearSession() { token = null; workspaceId = null; safeSet(TOKEN_KEY, null); safeSet(WS_KEY, null); emit(); }

export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }

// Headers attached to every API request. Bearer token when signed in; the
// workspace header is sent whenever one is selected (auth-on derives the
// workspace from it within the principal's memberships; auth-off uses it to
// pick the workspace directly, defaulting when absent).
export function authHeaders() {
  const h = {};
  if (token) h['Authorization'] = `Bearer ${token}`;
  if (workspaceId) h['X-Workspace-Id'] = workspaceId;
  return h;
}

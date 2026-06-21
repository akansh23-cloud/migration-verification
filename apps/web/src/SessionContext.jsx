// SessionContext.jsx — resolves whether the API runs with auth ON or OFF and,
// when ON, carries the signed-in principal, their workspace memberships, and the
// selected workspace. The whole app reads this to decide between the sign-in
// screen and the console, and to render the workspace switcher + sign-out.
//
// Resolution: GET /api/auth/me. It returns { authEnabled:false } in open mode,
// 401 when auth is on and we hold no/expired token, or the principal + their
// memberships when signed in.
import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api } from './api.js';
import {
  getToken, setToken, getWorkspaceId, setWorkspaceId as persistWorkspace,
  clearSession, subscribe,
} from './session.js';

const Ctx = createContext(null);
export const useSession = () => useContext(Ctx);

export function SessionProvider({ children }) {
  const [state, setState] = useState({ phase: 'loading' });
  const [tick, setTick] = useState(0);

  // Re-resolve when the stored token changes (sign-in, sign-out, or a 401).
  useEffect(() => subscribe(() => setTick((t) => t + 1)), []);

  const resolve = useCallback(async () => {
    try {
      const me = await api.me();
      if (!me.authEnabled) {
        setState({ phase: 'ready', authEnabled: false });
        return;
      }
      // auth on + authenticated
      const memberships = me.memberships || [];
      // Keep a valid workspace selected: the stored one if still a member, else
      // the first membership.
      const current = getWorkspaceId();
      const stillMember = memberships.some((m) => m.workspaceId === current);
      if (!stillMember) persistWorkspace(memberships[0]?.workspaceId || null);
      setState({
        phase: 'ready', authEnabled: true, authenticated: true,
        user: me.user, principalType: me.principalType, apiKey: me.apiKey,
        memberships, workspaceId: getWorkspaceId(),
      });
    } catch (e) {
      if (e.status === 401) {
        // auth on but no/expired token -> need sign-in
        setState({ phase: 'ready', authEnabled: true, authenticated: false });
      } else {
        setState({ phase: 'error', error: e });
      }
    }
  }, []);

  useEffect(() => { resolve(); }, [resolve, tick]);

  const signInOidc = async ({ organizationId, providerId, idToken }) => {
    const res = await api.signInOidc({ organizationId, providerId, idToken });
    setToken(res.token); // triggers re-resolve via subscribe
    return res;
  };
  const signOut = async () => {
    try { await api.signOut(); } catch { /* token may already be gone */ }
    clearSession();
  };
  const selectWorkspace = (id) => { persistWorkspace(id); setState((s) => ({ ...s, workspaceId: id })); };

  const value = {
    ...state,
    hasToken: !!getToken(),
    signInOidc,
    signOut,
    selectWorkspace,
    refresh: resolve,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

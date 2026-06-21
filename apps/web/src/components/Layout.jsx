// components/Layout.jsx — the application shell: a quiet left rail for primary
// navigation, a top bar carrying the product line and a live health pill, and
// the routed content. Console layout is the honest structure for an operational
// verification tool.
import React, { useEffect, useState } from 'react';
import { NavLink, Link, useLocation } from 'react-router-dom';
import { api } from '../api.js';
import { useSession } from '../SessionContext.jsx';

function HealthPill() {
  const [state, setState] = useState({ status: 'checking' });
  useEffect(() => {
    let alive = true;
    const ping = () => api.health().then(
      (h) => alive && setState(h),
      () => alive && setState({ status: 'down' })
    );
    ping();
    const t = setInterval(ping, 15000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const ok = state.status === 'ok';
  const down = state.status === 'down';
  const color = ok ? 'bg-emerald-500' : down ? 'bg-red-500' : 'bg-amber-400';
  const text = ok ? 'API healthy' : down ? 'API unreachable' : 'Checking…';
  return (
    <span className="chip" title={state.engineVersion ? `engine ${state.engineVersion}` : ''}>
      <span className={`h-2 w-2 rounded-full ${color}`} />
      {text}
      {state.engineVersion && <span className="text-slate-400">· engine {state.engineVersion}</span>}
    </span>
  );
}

const NAV = [
  { to: '/projects', label: 'Projects' },
  { to: '/connections', label: 'Connections' },
  { to: '/auditor', label: 'Auditor portal' },
];

export default function Layout({ children }) {
  const loc = useLocation();
  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[248px_1fr]">
      {/* Left rail */}
      <aside className="hidden border-r border-line bg-white lg:flex lg:flex-col">
        <Link to="/projects" className="flex items-center gap-2.5 border-b border-line px-5 py-4">
          <Logo />
          <div className="leading-tight">
            <div className="text-sm font-semibold text-ink">Migration Assurance</div>
            <div className="text-[11px] text-slate-400">Prove it before you cut over</div>
          </div>
        </Link>
        <nav className="flex-1 px-3 py-4">
          <div className="eyebrow px-2 pb-2">Workspace</div>
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              className={({ isActive }) =>
                `block rounded-lg px-3 py-2 text-sm font-medium ${
                  isActive || loc.pathname.startsWith(n.to)
                    ? 'bg-brand-soft text-brand'
                    : 'text-slate-600 hover:bg-slate-100'
                }`
              }
            >
              {n.label}
            </NavLink>
          ))}
        </nav>
        <div className="border-t border-line px-5 py-4 text-[11px] leading-relaxed text-slate-400">
          Deterministic engine. Counts, hashes, and verdicts are computed in code —
          never generated.
        </div>
      </aside>

      {/* Main column */}
      <div className="flex min-h-screen flex-col">
        <header className="flex items-center justify-between border-b border-line bg-white/90 px-5 py-3 backdrop-blur lg:px-8">
          <Link to="/projects" className="flex items-center gap-2 lg:hidden">
            <Logo />
            <span className="text-sm font-semibold">Migration Assurance</span>
          </Link>
          <div className="hidden lg:block" />
          <div className="flex items-center gap-3">
            <SessionBar />
            <HealthPill />
          </div>
        </header>
        <main className="mx-auto w-full max-w-6xl flex-1 px-5 py-8 lg:px-8">{children}</main>
      </div>
    </div>
  );
}

function SessionBar() {
  const session = useSession();
  if (!session || !session.authEnabled || !session.authenticated) return null;

  const memberships = session.memberships || [];
  const who = session.user?.email || session.user?.name || session.user?.subject || 'Signed in';

  return (
    <div className="flex items-center gap-2">
      {memberships.length > 0 && (
        <label className="flex items-center gap-1.5 text-xs text-slate-500">
          <span className="hidden sm:inline">Workspace</span>
          <select
            className="select h-8 py-0 text-xs"
            value={session.workspaceId || ''}
            onChange={(e) => session.selectWorkspace(e.target.value)}
            title="Switch workspace"
          >
            {memberships.map((m) => (
              <option key={m.workspaceId} value={m.workspaceId}>
                {(m.workspaceName || m.workspaceId)} · {m.role}
              </option>
            ))}
          </select>
        </label>
      )}
      <span className="hidden text-xs text-slate-500 md:inline" title={session.user?.subject || ''}>{who}</span>
      <button className="btn-ghost text-xs text-slate-500 hover:text-ink" onClick={() => session.signOut()}>
        Sign out
      </button>
    </div>
  );
}

function Logo() {
  // A small "checked ledger" mark: a column of rows with a tick. Quiet, on-brand.
  return (
    <span className="grid h-8 w-8 place-items-center rounded-lg bg-ink text-white">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M4 6h10M4 12h7M4 18h5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        <path d="M14.5 15.5l2.2 2.2 4.3-4.6" stroke="#A5B4FC" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

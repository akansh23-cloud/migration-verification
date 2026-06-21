// components/ui.jsx — small shared presentational primitives.
import React from 'react';

export function VerdictBadge({ verdict, status }) {
  // A run that is still running / failed-to-execute shows status; otherwise the
  // engine's verdict. ERROR means the run could not produce a verdict.
  if (status && status !== 'completed') {
    if (status === 'failed') return <span className="verdict verdict-error">Error</span>;
    return <span className="verdict verdict-pending">{status}</span>;
  }
  const v = (verdict || 'pending').toLowerCase();
  const cls =
    v === 'pass' ? 'verdict-pass' :
    v === 'warn' ? 'verdict-warn' :
    v === 'fail' ? 'verdict-fail' :
    v === 'error' ? 'verdict-error' : 'verdict-pending';
  return <span className={`verdict ${cls}`}>{verdict || '—'}</span>;
}

export function SeverityBadge({ severity }) {
  const s = (severity || '').toLowerCase();
  return <span className={`sev sev-${s || 'cosmetic'}`}>{severity || '—'}</span>;
}

export function Stat({ label, value }) {
  return (
    <div className="stat">
      <div className="stat-num">{value ?? '—'}</div>
      <div className="stat-label">{label}</div>
    </div>
  );
}

export function Empty({ title, children }) {
  return (
    <div className="card flex flex-col items-center justify-center px-6 py-14 text-center">
      <div className="mb-1 text-sm font-semibold text-ink">{title}</div>
      <div className="max-w-md text-sm text-slate-500">{children}</div>
    </div>
  );
}

export function Spinner({ label = 'Loading…' }) {
  return (
    <div className="flex items-center gap-2 py-10 text-sm text-slate-500">
      <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-slate-300 border-t-brand" />
      {label}
    </div>
  );
}

export function ErrorBox({ error }) {
  if (!error) return null;
  return (
    <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
      <span className="font-semibold">Something went wrong. </span>
      {error.message || String(error)}
    </div>
  );
}

export function Mono({ children, className = '' }) {
  return <span className={`font-mono ${className}`}>{children}</span>;
}

// Compact, locale-stable timestamp.
export function When({ value }) {
  if (!value) return <span className="text-slate-400">—</span>;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return <span className="text-slate-400">—</span>;
  return <time dateTime={value} title={value}>{d.toLocaleString()}</time>;
}

export function PageHeader({ eyebrow, title, actions, children }) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
      <div>
        {eyebrow && <div className="eyebrow mb-1">{eyebrow}</div>}
        <h1 className="text-2xl font-semibold tracking-tight text-ink">{title}</h1>
        {children && <p className="mt-1.5 max-w-2xl text-sm text-slate-500">{children}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

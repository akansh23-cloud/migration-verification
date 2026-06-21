// pages/Findings.jsx — the diagnosed findings for a run: severity, type, column,
// key, expected vs actual, and a plain-language message. This is a representative
// sample; the full, uncapped detail lives in the downloadable evidence JSON.
import React, { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../api.js';
import {
  PageHeader, Spinner, ErrorBox, Empty, SeverityBadge, VerdictBadge, Mono,
} from '../components/ui.jsx';

const ORDER = { critical: 4, high: 3, medium: 2, low: 1, cosmetic: 0 };

export default function Findings() {
  const { runId } = useParams();
  const [run, setRun] = useState(null);
  const [findings, setFindings] = useState(null);
  const [error, setError] = useState(null);
  const [sev, setSev] = useState('all');

  useEffect(() => {
    api.getRun(runId).then(setRun, setError);
    api.getFindings(runId).then(setFindings, setError);
  }, [runId]);

  const counts = useMemo(() => {
    const c = {};
    for (const f of findings || []) c[f.severity] = (c[f.severity] || 0) + 1;
    return c;
  }, [findings]);

  const shown = useMemo(() => {
    const list = (findings || []).slice().sort((a, b) => (ORDER[b.severity] ?? -1) - (ORDER[a.severity] ?? -1));
    return sev === 'all' ? list : list.filter((f) => f.severity === sev);
  }, [findings, sev]);

  return (
    <div>
      <Link to={`/runs/${runId}`} className="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-ink">
        ← Run {run ? '' : ''}<Mono className="text-xs">{runId}</Mono>
      </Link>
      <PageHeader
        eyebrow="Findings"
        title="What differs, and how much it matters"
        actions={run && <a className="btn-secondary" href={api.evidenceUrl(runId)}>Download full evidence</a>}
      >
        {run && <span className="inline-flex items-center gap-2">Run verdict <VerdictBadge verdict={run.verdict} status={run.status} /></span>}
      </PageHeader>

      <div className="mb-6"><ErrorBox error={error} /></div>

      {findings === null ? (
        <Spinner label="Loading findings…" />
      ) : findings.length === 0 ? (
        <Empty title="No findings recorded">
          This run produced no diagnosed findings. If the verdict is a FAIL, the cause is in the
          aggregate gate or row counts — open the evidence report for the full breakdown.
        </Empty>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap gap-2">
            <Filter label={`All (${findings.length})`} active={sev === 'all'} onClick={() => setSev('all')} />
            {['critical', 'high', 'medium', 'low', 'cosmetic'].filter((s) => counts[s]).map((s) => (
              <Filter key={s} label={`${s} (${counts[s]})`} active={sev === s} onClick={() => setSev(s)} />
            ))}
          </div>

          <div className="card overflow-x-auto">
            <table className="tbl">
              <thead>
                <tr>
                  <th>Severity</th><th>Type</th><th>Column</th><th>Key</th>
                  <th>Expected</th><th>Actual</th><th>Message</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((f) => (
                  <tr key={f.id}>
                    <td><SeverityBadge severity={f.severity} /></td>
                    <td><Mono className="text-xs text-slate-600">{f.type}</Mono></td>
                    <td>{f.column ? <Mono className="text-xs">{f.column}</Mono> : <span className="text-slate-400">—</span>}</td>
                    <td>{f.key ? <Mono className="text-xs text-slate-500">{f.key}</Mono> : <span className="text-slate-400">—</span>}</td>
                    <td><Val v={f.expectedValue} /></td>
                    <td><Val v={f.actualValue} /></td>
                    <td className="max-w-sm text-slate-600">{f.message || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-xs text-slate-500">
            Findings shown are a representative, capped sample for triage. The run record holds the
            authoritative totals; the downloadable <Mono>reconciliation.json</Mono> holds every difference.
          </p>
        </>
      )}
    </div>
  );
}

function Val({ v }) {
  if (v === null || v === undefined || v === '') return <span className="text-slate-400">—</span>;
  return <Mono className="text-xs">{String(v)}</Mono>;
}

function Filter({ label, active, onClick }) {
  return (
    <button
      onClick={onClick}
      className={`rounded-full border px-3 py-1 text-xs font-medium capitalize transition-colors ${
        active ? 'border-brand bg-brand-soft text-brand' : 'border-line bg-white text-slate-600 hover:bg-slate-50'
      }`}
    >
      {label}
    </button>
  );
}

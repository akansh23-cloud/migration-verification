// pages/ProjectDetail.jsx — one project: its table pairs (each runnable inline),
// pass/fail summary, and the most recent runs.
import React, { useCallback, useEffect, useState } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import {
  PageHeader, Spinner, ErrorBox, Empty, VerdictBadge, When, Mono, Stat,
} from '../components/ui.jsx';

export default function ProjectDetail() {
  const { projectId } = useParams();
  const navigate = useNavigate();
  const [project, setProject] = useState(null);
  const [pairs, setPairs] = useState(null);
  const [runs, setRuns] = useState(null);
  const [error, setError] = useState(null);
  const [runningId, setRunningId] = useState(null);

  const load = useCallback(() => {
    setError(null);
    api.getProject(projectId).then(setProject, setError);
    api.listTablePairs(projectId).then(setPairs, setError);
    api.listProjectRuns(projectId).then(setRuns, setError);
  }, [projectId]);
  useEffect(load, [load]);

  const runVerification = async (tablePairId) => {
    setRunningId(tablePairId);
    setError(null);
    try {
      const run = await api.createRun(tablePairId);
      navigate(`/runs/${run.id}`);
    } catch (e) {
      setError(e);
      setRunningId(null);
      load();
    }
  };

  if (error && !project) return <div className="space-y-4"><BackLink /> <ErrorBox error={error} /></div>;
  if (!project) return <Spinner label="Loading project…" />;

  const s = project.stats;

  return (
    <div>
      <BackLink />
      <PageHeader
        eyebrow="Project"
        title={project.name}
        actions={
          <>
            <Link className="btn-secondary" to={`/projects/${projectId}/runs`}>Run history</Link>
            <Link className="btn-primary" to={`/projects/${projectId}/table-pairs/new`}>New table pair</Link>
          </>
        }
      >
        {project.description}
      </PageHeader>

      <div className="mb-6"><ErrorBox error={error} /></div>

      <div className="mb-8 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Table pairs" value={s.tablePairCount} />
        <Stat label="Total runs" value={s.runCount} />
        <Stat label="Passed" value={s.passCount} />
        <Stat label="Failed" value={s.failCount} />
      </div>

      {/* Table pairs */}
      <section className="mb-10">
        <div className="eyebrow mb-3">Table pairs</div>
        {pairs === null ? (
          <Spinner />
        ) : pairs.length === 0 ? (
          <Empty title="No table pairs yet">
            A table pair defines a source, a target, and the key columns that join them.{' '}
            <Link className="text-brand hover:underline" to={`/projects/${projectId}/table-pairs/new`}>
              Create one
            </Link>{' '}to run a verification.
          </Empty>
        ) : (
          <div className="space-y-3">
            {pairs.map((tp) => (
              <div key={tp.id} className="card flex flex-wrap items-center justify-between gap-4 p-4">
                <div className="min-w-0">
                  <div className="font-semibold text-ink">{tp.name}</div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
                    <Endpoint label="source" descriptor={tp.source} />
                    <span className="text-slate-300">→</span>
                    <Endpoint label="target" descriptor={tp.target} />
                    <span className="text-slate-300">·</span>
                    <span>key <Mono className="text-slate-600">{(tp.keyColumns || []).join(', ') || '—'}</Mono></span>
                  </div>
                </div>
                <button
                  className="btn-primary shrink-0"
                  onClick={() => runVerification(tp.id)}
                  disabled={runningId === tp.id}
                >
                  {runningId === tp.id ? 'Running…' : 'Run verification'}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Latest runs */}
      <section>
        <div className="mb-3 flex items-center justify-between">
          <div className="eyebrow">Latest runs</div>
          {runs && runs.length > 0 && (
            <Link className="text-xs font-medium text-brand hover:underline" to={`/projects/${projectId}/runs`}>
              View all
            </Link>
          )}
        </div>
        {runs === null ? (
          <Spinner />
        ) : runs.length === 0 ? (
          <Empty title="No runs yet">Run a verification on a table pair to produce evidence.</Empty>
        ) : (
          <div className="card overflow-hidden">
            <table className="tbl">
              <thead>
                <tr><th>Verdict</th><th>Run</th><th>Matched</th><th>Issues</th><th>When</th></tr>
              </thead>
              <tbody>
                {runs.slice(0, 6).map((r) => (
                  <tr key={r.id} className="cursor-pointer" onClick={() => navigate(`/runs/${r.id}`)}>
                    <td><VerdictBadge verdict={r.verdict} status={r.status} /></td>
                    <td><Mono className="text-xs text-slate-500">{r.id}</Mono></td>
                    <td>{r.matchedRows ?? '—'}</td>
                    <td>{issueSummary(r)}</td>
                    <td className="text-slate-500"><When value={r.createdAt} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function issueSummary(r) {
  if (r.status !== 'completed') return <span className="text-slate-400">—</span>;
  const parts = [];
  if (r.mismatchedRows) parts.push(`${r.mismatchedRows} mismatched`);
  if (r.missingRows) parts.push(`${r.missingRows} missing`);
  if (r.extraRows) parts.push(`${r.extraRows} extra`);
  if (r.aggregateFailures) parts.push(`${r.aggregateFailures} gate`);
  return parts.length ? parts.join(' · ') : <span className="text-emerald-600">clean</span>;
}

function Endpoint({ label, descriptor }) {
  const type = descriptor?.type || '—';
  const detail = descriptor?.path || descriptor?.table || (descriptor?.hasCredentials ? 'live connection' : '');
  return (
    <span>
      <span className="text-slate-400">{label}</span>{' '}
      <span className="chip">{type}</span>{' '}
      {detail && <Mono className="text-slate-600">{detail}</Mono>}
    </span>
  );
}

function BackLink() {
  return (
    <Link to="/projects" className="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-ink">
      ← All projects
    </Link>
  );
}

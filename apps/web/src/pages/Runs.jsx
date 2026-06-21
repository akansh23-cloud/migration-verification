// pages/Runs.jsx — full run history for a project.
import React, { useEffect, useState } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { PageHeader, Spinner, ErrorBox, Empty, VerdictBadge, When, Mono } from '../components/ui.jsx';

export default function Runs() {
  const { projectId } = useParams();
  const navigate = useNavigate();
  const [project, setProject] = useState(null);
  const [runs, setRuns] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    api.getProject(projectId).then(setProject, setError);
    api.listProjectRuns(projectId).then(setRuns, setError);
  }, [projectId]);

  return (
    <div>
      <Link to={`/projects/${projectId}`} className="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-ink">
        ← {project ? project.name : 'Project'}
      </Link>
      <PageHeader eyebrow="Run history" title="Verification runs">
        Every run is a permanent record with its own evidence bundle: a verdict, row-level counts, and a content hash.
      </PageHeader>

      <div className="mb-6"><ErrorBox error={error} /></div>

      {runs === null ? (
        <Spinner label="Loading runs…" />
      ) : runs.length === 0 ? (
        <Empty title="No runs yet">Trigger a verification from a table pair to see it here.</Empty>
      ) : (
        <div className="card overflow-x-auto">
          <table className="tbl">
            <thead>
              <tr>
                <th>Verdict</th><th>Run</th>
                <th>Source</th><th>Target</th><th>Matched</th>
                <th>Mism.</th><th>Missing</th><th>Extra</th><th>Gate</th>
                <th>When</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id} className="cursor-pointer" onClick={() => navigate(`/runs/${r.id}`)}>
                  <td><VerdictBadge verdict={r.verdict} status={r.status} /></td>
                  <td><Mono className="text-xs text-slate-500">{r.id}</Mono></td>
                  <td className="tabular-nums">{r.sourceRowCount ?? '—'}</td>
                  <td className="tabular-nums">{r.targetRowCount ?? '—'}</td>
                  <td className="tabular-nums">{r.matchedRows ?? '—'}</td>
                  <td className="tabular-nums">{r.mismatchedRows ?? '—'}</td>
                  <td className="tabular-nums">{r.missingRows ?? '—'}</td>
                  <td className="tabular-nums">{r.extraRows ?? '—'}</td>
                  <td className="tabular-nums">{r.aggregateFailures ?? '—'}</td>
                  <td className="whitespace-nowrap text-slate-500"><When value={r.createdAt} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

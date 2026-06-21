// pages/ReportViewer.jsx — embeds the engine's self-contained HTML evidence
// report (served by the API) and offers the JSON download alongside it.
import React, { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../api.js';
import { PageHeader, Spinner, ErrorBox, Mono, VerdictBadge } from '../components/ui.jsx';

export default function ReportViewer() {
  const { runId } = useParams();
  const [run, setRun] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => { api.getRun(runId).then(setRun, setError); }, [runId]);

  if (error && !run) return <div className="space-y-4"><Back runId={runId} /> <ErrorBox error={error} /></div>;
  if (!run) return <Spinner label="Loading report…" />;

  const available = run.status === 'completed' && run.links?.report;

  return (
    <div>
      <Back runId={runId} />
      <PageHeader
        eyebrow="Evidence report"
        title="Reconciliation report"
        actions={
          available && (
            <>
              <a className="btn-secondary" href={api.reportUrl(runId)} target="_blank" rel="noreferrer">Open in new tab</a>
              <a className="btn-primary" href={api.evidenceUrl(runId)}>Download JSON</a>
            </>
          )
        }
      >
        <span className="inline-flex items-center gap-2">
          <Mono className="text-xs">{run.id}</Mono>
          <VerdictBadge verdict={run.verdict} status={run.status} />
        </span>
      </PageHeader>

      <div className="mb-6"><ErrorBox error={error} /></div>

      {!available ? (
        <div className="card p-8 text-sm text-slate-500">
          No HTML report is available for this run{run.errorMessage ? <> — {run.errorMessage}</> : '.'}
        </div>
      ) : (
        <div className="card overflow-hidden">
          <div className="flex items-center justify-between border-b border-line bg-slate-50 px-4 py-2 text-xs text-slate-500">
            <span>Rendered by the verification engine · served from the run’s evidence bundle</span>
            <Mono className="hidden sm:inline">{run.artifacts.reportHtmlPath}</Mono>
          </div>
          <iframe
            title="Evidence report"
            src={api.reportUrl(runId)}
            className="h-[78vh] w-full bg-white"
            sandbox="allow-same-origin"
          />
        </div>
      )}
    </div>
  );
}

function Back({ runId }) {
  return (
    <Link to={`/runs/${runId}`} className="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-ink">
      ← Run detail
    </Link>
  );
}

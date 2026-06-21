// pages/RunDetail.jsx — the verdict and its evidence. A calm banner states the
// outcome; the stat grid shows the row-level reconciliation; the evidence ledger
// (the signature surface) shows the audit material — run id, engine version,
// rules + evidence hashes, and artifact paths.
import React from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../api.js';
import { useRun } from '../hooks/useRun.js';
import { PageHeader, Spinner, ErrorBox, VerdictBadge, When, Mono } from '../components/ui.jsx';

export default function RunDetail() {
  const { runId } = useParams();
  const { run, error, polling } = useRun(runId);

  if (error && !run) return <div className="space-y-4"><Back /> <ErrorBox error={error} /></div>;
  if (!run) return <Spinner label="Loading run…" />;

  const completed = run.status === 'completed';
  const failedToRun = run.status === 'failed';
  const inProgress = !completed && !failedToRun;

  return (
    <div>
      <Back projectId={run.projectId} />
      <PageHeader
        eyebrow="Verification run"
        title={<span className="font-mono text-xl">{run.id}</span>}
        actions={
          completed && (
            <>
              <Link className="btn-secondary" to={`/runs/${run.id}/findings`}>View findings</Link>
              <Link className="btn-secondary" to={`/auditor/${run.id}`}>Auditor view</Link>
              <a className="btn-secondary" href={api.reportUrl(run.id)} target="_blank" rel="noreferrer">Open report</a>
              <a className="btn-primary" href={api.evidenceUrl(run.id)}>Download evidence</a>
            </>
          )
        }
      />

      {/* Verdict banner */}
      <div className={`mb-8 flex flex-wrap items-center justify-between gap-4 rounded-xl border p-5 ${bannerClass(run)}`}>
        <div className="flex items-center gap-4">
          <VerdictBadge verdict={run.verdict} status={run.status} />
          <div>
            <div className="text-sm font-semibold text-ink">{headline(run)}</div>
            <div className="text-xs text-slate-500">
              Ran <When value={run.startedAt || run.createdAt} />
              {run.completedAt && <> · finished <When value={run.completedAt} /></>}
            </div>
          </div>
        </div>
      </div>

      {inProgress && (
        <div className="mb-8 flex items-center gap-3 rounded-lg border border-brand/30 bg-brand-soft/50 px-4 py-3 text-sm text-ink">
          <span className="inline-block h-3 w-3 animate-pulse rounded-full bg-brand" />
          <span>
            {run.status === 'pending' ? 'Queued — waiting for a worker to pick this up…' : 'Verification running…'}
            {polling && <span className="text-slate-500"> This page updates automatically.</span>}
          </span>
        </div>
      )}

      {failedToRun && (
        <div className="mb-8 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <div className="font-semibold">This run could not produce a verdict.</div>
          <div className="mt-1">{run.errorMessage}</div>
        </div>
      )}

      {completed && (
        <>
          {/* Counts */}
          <section className="mb-8">
            <div className="eyebrow mb-3">Reconciliation</div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-7">
              <Count label="Source rows" value={run.sourceRowCount} />
              <Count label="Target rows" value={run.targetRowCount} />
              <Count label="Matched" value={run.matchedRows} tone="good" />
              <Count label="Mismatched" value={run.mismatchedRows} tone={run.mismatchedRows ? 'bad' : null} />
              <Count label="Missing" value={run.missingRows} tone={run.missingRows ? 'bad' : null} />
              <Count label="Extra" value={run.extraRows} tone={run.extraRows ? 'bad' : null} />
              <Count label="Gate fails" value={run.aggregateFailures} tone={run.aggregateFailures ? 'bad' : null} />
            </div>
          </section>

          {/* Evidence ledger */}
          <section className="mb-8">
            <div className="mb-3 flex items-center justify-between">
              <div className="eyebrow">Evidence</div>
              <span className="text-xs text-slate-400">Content-addressed · reproducible</span>
            </div>
            <div className="ledger">
              <Row k="Run ID" v={run.id} />
              <Row k="Engine" v={run.engineVersion} />
              <Row k="Verdict" v={run.verdict} />
              <Row k="Evidence hash" v={run.evidenceHash} />
              <Row k="Rules hash" v={run.rulesHash} />
              <Row k="Evidence JSON" v={run.artifacts.evidenceJsonPath} />
              <Row k="HTML report" v={run.artifacts.reportHtmlPath} />
              <Row k="Manifest" v={run.artifacts.manifestPath} />
            </div>
            <p className="mt-2 text-xs text-slate-500">
              The evidence hash is computed from the canonical reconciliation output. An identical
              source/target/rules combination reproduces the same hash — that’s what makes the bundle audit-grade.
            </p>
          </section>

          <div className="flex flex-wrap gap-2">
            <Link className="btn-secondary" to={`/runs/${run.id}/findings`}>View findings</Link>
            <Link className="btn-secondary" to={`/runs/${run.id}/report`}>Evidence report viewer</Link>
            <a className="btn-secondary" href={api.reportUrl(run.id)} target="_blank" rel="noreferrer">Open report in new tab</a>
            <a className="btn-primary" href={api.evidenceUrl(run.id)}>Download reconciliation.json</a>
          </div>
        </>
      )}
    </div>
  );
}

function bannerClass(run) {
  if (run.status === 'failed') return 'border-slate-300 bg-slate-50';
  switch ((run.verdict || '').toUpperCase()) {
    case 'PASS': return 'border-emerald-200 bg-emerald-50/60';
    case 'WARN': return 'border-amber-200 bg-amber-50/60';
    case 'FAIL': return 'border-red-200 bg-red-50/60';
    default: return 'border-line bg-white';
  }
}

function headline(run) {
  if (run.status === 'failed') return 'Run did not complete';
  switch ((run.verdict || '').toUpperCase()) {
    case 'PASS': return 'Source and target reconcile — safe to cut over on these checks.';
    case 'WARN': return 'Reconciled with warnings — review before cutting over.';
    case 'FAIL': return 'Source and target do not reconcile — do not cut over yet.';
    default: return 'Verification complete.';
  }
}

function Count({ label, value, tone }) {
  const num =
    tone === 'good' ? 'text-emerald-700' :
    tone === 'bad' ? 'text-red-700' : 'text-ink';
  return (
    <div className="stat">
      <div className={`stat-num ${num}`}>{value ?? '—'}</div>
      <div className="stat-label">{label}</div>
    </div>
  );
}

function Row({ k, v }) {
  return (
    <div className="ledger-row">
      <div className="ledger-key">{k}</div>
      <div className="ledger-val">{v || <span className="text-slate-400">—</span>}</div>
    </div>
  );
}

function Back({ projectId }) {
  return (
    <Link to={projectId ? `/projects/${projectId}/runs` : '/projects'}
      className="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-ink">
      ← Run history
    </Link>
  );
}

// pages/AuditorPortal.jsx — the external reviewer's seat. Read-only by intent:
// open any run, read the verdict + findings, and — the trust moment — RE-VERIFY
// the evidence in the browser. The API recomputes the engine's canonical hash
// AND verifies the Ed25519 signature over it, and we show both results. The
// reviewer can map the migration to named control frameworks (SOX/Basel/RBI/
// SEBI/GDPR) and export a single, reproducible compliance pack.
import React, { useEffect, useState } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { api } from '../api.js';
import { useRun } from '../hooks/useRun.js';
import { PageHeader, Spinner, ErrorBox, VerdictBadge, SeverityBadge, When } from '../components/ui.jsx';

const FRAMEWORKS = ['SOX', 'BASEL', 'RBI', 'SEBI', 'GDPR'];

export default function AuditorPortal() {
  const { runId } = useParams();
  if (!runId) return <OpenRun />;
  return <ReviewRun runId={runId} />;
}

// --- entry: open any run by id ------------------------------------------------
function OpenRun() {
  const [id, setId] = useState('');
  const nav = useNavigate();
  return (
    <div>
      <PageHeader eyebrow="Auditor portal" title="Open a verification" >
        <p className="max-w-2xl text-sm text-slate-500">
          A read-only review seat. Enter a run id to inspect its verdict and findings,
          re-verify its signed evidence in your browser, and export a compliance pack.
        </p>
      </PageHeader>
      <div className="card max-w-xl p-5">
        <label className="eyebrow mb-2 block">Run id</label>
        <div className="flex gap-2">
          <input
            className="input input-mono flex-1"
            placeholder="run_…"
            value={id}
            onChange={(e) => setId(e.target.value.trim())}
            onKeyDown={(e) => { if (e.key === 'Enter' && id) nav(`/auditor/${id}`); }}
          />
          <button className="btn-primary" disabled={!id} onClick={() => nav(`/auditor/${id}`)}>Open</button>
        </div>
        <p className="mt-3 text-xs text-slate-500">
          You can also reach this view from any run via “Auditor view”.
        </p>
      </div>
    </div>
  );
}

// --- the review --------------------------------------------------------------
function ReviewRun({ runId }) {
  const { run, error } = useRun(runId);

  if (error && !run) return <div className="space-y-4"><Back /><ErrorBox error={error} /></div>;
  if (!run) return <Spinner label="Loading run…" />;
  const completed = run.status === 'completed';

  return (
    <div className="space-y-8">
      <Back />
      <PageHeader
        eyebrow="Auditor portal · read-only"
        title={<span className="font-mono text-xl">{run.id}</span>}
        actions={
          completed && (
            <>
              <a className="btn-secondary" href={api.evidenceUrl(run.id)}>reconciliation.json</a>
              <a className="btn-secondary" href={api.signatureUrl(run.id)}>signature.json</a>
              <a className="btn-primary" href={api.compliancePackUrl(run.id)}>Export compliance pack</a>
            </>
          )
        }
      />

      {/* Verdict */}
      <div className={`flex flex-wrap items-center justify-between gap-4 rounded-xl border p-5 ${bannerClass(run)}`}>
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

      {!completed && (
        <div className="rounded-lg border border-slate-300 bg-slate-50 px-4 py-3 text-sm text-slate-600">
          This run has not completed, so there is no evidence to verify yet.
        </div>
      )}

      {completed && (
        <>
          <VerifyPanel run={run} />
          <Reconciliation run={run} />
          <Findings runId={run.id} />
          <Controls run={run} />
        </>
      )}
    </div>
  );
}

// The signature moment: recompute + compare, in the browser, on demand.
function VerifyPanel({ run }) {
  const [state, setState] = useState({ phase: 'idle' });
  const verify = async () => {
    setState({ phase: 'checking' });
    try { setState({ phase: 'done', result: await api.verifyRun(run.id) }); }
    catch (e) { setState({ phase: 'error', error: e }); }
  };
  const r = state.result;
  const ok = r?.verified === true;

  return (
    <section className="card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
        <div>
          <div className="eyebrow">Independent verification</div>
          <div className="mt-0.5 text-sm text-slate-500">
            Recompute the evidence hash and verify its Ed25519 signature — server-side and model-free.
          </div>
        </div>
        <button className="btn-primary" onClick={verify} disabled={state.phase === 'checking'}>
          {state.phase === 'checking' ? 'Verifying…' : 'Re-verify evidence'}
        </button>
      </div>

      <div className="px-5 py-4">
        {state.phase === 'idle' && (
          <p className="text-sm text-slate-500">
            Click <span className="font-medium text-ink">Re-verify</span> to recompute the hash and check the
            signature over it.
          </p>
        )}
        {state.phase === 'error' && <ErrorBox error={state.error} />}
        {state.phase === 'done' && (
          <div className="space-y-3">
            <div className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm font-semibold ${
              ok ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-red-200 bg-red-50 text-red-700'}`}>
              <span className={`h-2 w-2 rounded-full ${ok ? 'bg-emerald-500' : 'bg-red-500'}`} />
              {ok ? 'Verified — hash matches and the signature is valid' : 'Failed — evidence does not verify'}
            </div>
            {!ok && r?.reason && <p className="text-sm text-red-700">{r.reason}</p>}
            <div className="ledger">
              <HashRow k="Recorded hash" v={r.recordedEvidenceHash} />
              <HashRow k="Recomputed hash" v={r.recomputedEvidenceHash} match={r.matchesRecorded} />
              <Row k="Signature present" v={fmtBool(r.signature?.present)} />
              <Row k="Signature valid" v={fmtBool(r.signature?.valid)} />
              <Row k="Verdict" v={r.verdict} />
              <Row k="Engine" v={r.engineVersion} />
            </div>
            {r.signature?.present && (
              <p className="text-xs text-slate-500">
                Signed with <span className="font-mono">{r.signature.alg}</span> · key{' '}
                <span className="font-mono">{r.signature.keyId}</span>. For a zero-trust check, an auditor pins the
                public key from <span className="font-mono">/api/signing-key</span> out-of-band and re-verifies fully
                offline with the engine’s <span className="font-mono">verify-evidence</span> CLI.
              </p>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function Reconciliation({ run }) {
  return (
    <section>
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
  );
}

function Findings({ runId }) {
  const [findings, setFindings] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { api.getFindings(runId).then(setFindings, setError); }, [runId]);

  return (
    <section>
      <div className="eyebrow mb-3">Findings</div>
      {error && <ErrorBox error={error} />}
      {!findings && !error && <Spinner label="Loading findings…" />}
      {findings && findings.length === 0 && (
        <div className="card px-5 py-8 text-center text-sm text-slate-500">No differences recorded for this run.</div>
      )}
      {findings && findings.length > 0 && (
        <div className="card overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-slate-400">
                <th className="px-4 py-2 font-medium">Severity</th>
                <th className="px-4 py-2 font-medium">Type</th>
                <th className="px-4 py-2 font-medium">Column</th>
                <th className="px-4 py-2 font-medium">Detail</th>
              </tr>
            </thead>
            <tbody>
              {findings.map((f, i) => (
                <tr key={f.id || i} className="border-b border-line/60 last:border-0 align-top">
                  <td className="px-4 py-2"><SeverityBadge severity={f.severity} /></td>
                  <td className="px-4 py-2 font-mono text-xs text-slate-600">{f.type || '—'}</td>
                  <td className="px-4 py-2 font-mono text-xs text-slate-600">{f.columnName || '—'}</td>
                  <td className="px-4 py-2 text-slate-700">{f.message || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="px-4 py-2 text-xs text-slate-400">
            A representative sample for triage; the downloadable reconciliation.json holds every difference.
          </div>
        </div>
      )}
    </section>
  );
}

function Controls({ run }) {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [form, setForm] = useState({ framework: 'SOX', controlId: '', controlName: '', note: '' });
  const [busy, setBusy] = useState(false);

  const load = () => api.listControls(run.tablePairId).then(setRows, setError);
  useEffect(() => { load(); /* eslint-disable-next-line */ }, [run.tablePairId]);

  const add = async () => {
    if (!form.controlId.trim()) return;
    setBusy(true); setError(null);
    try {
      await api.addControl(run.tablePairId, {
        framework: form.framework, controlId: form.controlId.trim(),
        controlName: form.controlName.trim() || undefined, note: form.note.trim() || undefined,
      });
      setForm({ framework: form.framework, controlId: '', controlName: '', note: '' });
      await load();
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const remove = async (id) => { setError(null); try { await api.removeControl(id); await load(); } catch (e) { setError(e); } };

  return (
    <section>
      <div className="mb-3 flex items-center justify-between">
        <div className="eyebrow">Control mapping</div>
        <span className="text-xs text-slate-400">Travels in the compliance pack</span>
      </div>
      {error && <div className="mb-3"><ErrorBox error={error} /></div>}

      <div className="card overflow-hidden">
        {/* add row */}
        <div className="flex flex-wrap items-end gap-2 border-b border-line bg-slate-50/60 px-4 py-3">
          <div>
            <label className="eyebrow mb-1 block">Framework</label>
            <select className="input" value={form.framework}
              onChange={(e) => setForm({ ...form, framework: e.target.value })}>
              {FRAMEWORKS.map((f) => <option key={f} value={f}>{f}</option>)}
            </select>
          </div>
          <div className="min-w-[8rem]">
            <label className="eyebrow mb-1 block">Control id</label>
            <input className="input input-mono" placeholder="SOX-404"
              value={form.controlId} onChange={(e) => setForm({ ...form, controlId: e.target.value })} />
          </div>
          <div className="min-w-[10rem] flex-1">
            <label className="eyebrow mb-1 block">Name (optional)</label>
            <input className="input" placeholder="ICFR — completeness"
              value={form.controlName} onChange={(e) => setForm({ ...form, controlName: e.target.value })} />
          </div>
          <button className="btn-primary" disabled={busy || !form.controlId.trim()} onClick={add}>Map control</button>
        </div>

        {!rows && <div className="px-4 py-6"><Spinner label="Loading controls…" /></div>}
        {rows && rows.length === 0 && (
          <div className="px-4 py-8 text-center text-sm text-slate-500">
            No controls mapped yet. Map this migration to the controls it satisfies.
          </div>
        )}
        {rows && rows.length > 0 && (
          <table className="w-full text-sm">
            <tbody>
              {rows.map((c) => (
                <tr key={c.id} className="border-b border-line/60 last:border-0">
                  <td className="px-4 py-2 w-20"><span className="chip">{c.framework}</span></td>
                  <td className="px-4 py-2 font-mono text-xs">{c.controlId}</td>
                  <td className="px-4 py-2 text-slate-700">{c.controlName || <span className="text-slate-400">—</span>}</td>
                  <td className="px-4 py-2 text-right">
                    <button className="btn-ghost text-xs text-slate-500 hover:text-red-600" onClick={() => remove(c.id)}>Remove</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

// --- small helpers (local to the portal) -------------------------------------
function fmtBool(v) {
  if (v === true) return 'yes';
  if (v === false) return 'no';
  return '—';
}
function Count({ label, value, tone }) {
  const num = tone === 'good' ? 'text-emerald-700' : tone === 'bad' ? 'text-red-700' : 'text-ink';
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
function HashRow({ k, v, match }) {
  return (
    <div className="ledger-row">
      <div className="ledger-key">{k}</div>
      <div className={`ledger-val break-all ${match === false ? 'text-red-700' : match === true ? 'text-emerald-700' : ''}`}>
        {v || <span className="text-slate-400">—</span>}
      </div>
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
    case 'PASS': return 'Source and target reconcile on these checks.';
    case 'WARN': return 'Reconciled with warnings — review before relying on it.';
    case 'FAIL': return 'Source and target do not reconcile.';
    default: return 'Verification complete.';
  }
}
function Back() {
  return (
    <Link to="/auditor" className="inline-flex items-center gap-1 text-sm text-slate-500 hover:text-ink">← Open another run</Link>
  );
}

// pages/CreateTablePair.jsx — define a source, a target, key columns, and
// optional column types, then save. CSV/JSONL run locally. Live warehouses
// (Databricks, Oracle, SQL Server, Db2, ODBC) run via a saved connection
// profile + the worker; Snowflake is shown but held behind a "flip on later"
// stub. The type list and ready flags come from @map/shared so the UI tracks
// the API's supported set automatically.
import React, { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { CONNECTION_TYPES } from '@map/shared';
import { api } from '../api.js';
import { PageHeader, ErrorBox, Mono } from '../components/ui.jsx';

// Map the shared contract to what this form needs: `file` sources take a path;
// live sources take a connection profile + table.
const TYPES = CONNECTION_TYPES.map((c) => ({
  type: c.type,
  label: c.label,
  ready: c.ready,
  live: c.live,
  file: !c.live && c.requiresPath,
}));

const DEMO = {
  source: 'packages/verification-engine/examples/source.csv',
  target: 'packages/verification-engine/examples/target_broken.csv',
};

export default function CreateTablePair() {
  const { projectId } = useParams();
  const navigate = useNavigate();
  const [project, setProject] = useState(null);
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);

  const [name, setName] = useState('');
  const [source, setSource] = useState({ type: 'csv', path: '' });
  const [target, setTarget] = useState({ type: 'csv', path: '' });
  const [keyColumns, setKeyColumns] = useState('id');
  const [columnTypes, setColumnTypes] = useState('');
  const [clientSort, setClientSort] = useState(false);
  const [profiles, setProfiles] = useState([]);

  useEffect(() => { api.getProject(projectId).then(setProject, setError); }, [projectId]);
  // Connection profiles power the live-source picker. A failure here is
  // non-fatal (the file path still works), so it only clears the list.
  useEffect(() => { api.listConnectionProfiles().then(setProfiles, () => setProfiles([])); }, []);

  const columnTypesError = useMemo(() => {
    if (!columnTypes.trim()) return null;
    try { JSON.parse(columnTypes); return null; }
    catch { return 'Column types must be valid JSON, e.g. {"amount":"NUMBER(12,2)"}'; }
  }, [columnTypes]);

  const fillDemo = () => {
    setName('Transactions: legacy → warehouse');
    setSource({ type: 'csv', path: DEMO.source });
    setTarget({ type: 'csv', path: DEMO.target });
    setKeyColumns('id');
    setColumnTypes(JSON.stringify({
      id: 'NUMBER(10)', source_system: 'VARCHAR(20)', received_at: 'TIMESTAMP_NTZ',
      amount: 'NUMBER(12,2)', score: 'FLOAT', payload: 'VARCHAR(16777216)',
    }, null, 2));
  };

  const submit = async () => {
    setError(null);
    if (!name.trim()) { setError(new Error('A table-pair name is required.')); return; }
    if (columnTypesError) { setError(new Error(columnTypesError)); return; }

    const rules = {};
    if (columnTypes.trim()) rules.columnTypes = JSON.parse(columnTypes);
    if (clientSort) rules.clientSort = true;

    setSaving(true);
    try {
      const tp = await api.createTablePair(projectId, {
        name: name.trim(),
        source: cleanDescriptor(source),
        target: cleanDescriptor(target),
        keyColumns: keyColumns.split(',').map((s) => s.trim()).filter(Boolean),
        rules,
      });
      navigate(`/projects/${projectId}`, { state: { createdPair: tp.id } });
    } catch (e) {
      setError(e);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-3xl">
      <Link to={`/projects/${projectId}`} className="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-ink">
        ← {project ? project.name : 'Project'}
      </Link>
      <PageHeader
        eyebrow="New table pair"
        title="Define a verification"
        actions={<button className="btn-secondary" onClick={fillDemo}>Use demo data</button>}
      >
        Point at a source and a target, name the key columns that join them, and
        optionally declare column types so the aggregate gate runs typed checks.
      </PageHeader>

      <div className="mb-6"><ErrorBox error={error} /></div>

      <div className="card space-y-6 p-6">
        <div>
          <label className="label" htmlFor="tp-name">Name</label>
          <input id="tp-name" className="input" placeholder="Transactions: legacy → warehouse"
            value={name} onChange={(e) => setName(e.target.value)} />
        </div>

        <div className="grid gap-6 sm:grid-cols-2">
          <DescriptorFields title="Source" descriptor={source} onChange={setSource} profiles={profiles} />
          <DescriptorFields title="Target" descriptor={target} onChange={setTarget} profiles={profiles} />
        </div>

        <div className="grid gap-6 sm:grid-cols-2">
          <div>
            <label className="label" htmlFor="tp-keys">Key columns</label>
            <input id="tp-keys" className="input-mono" placeholder="id"
              value={keyColumns} onChange={(e) => setKeyColumns(e.target.value)} />
            <div className="hint">Comma-separated. Used to align rows between source and target.</div>
          </div>
        </div>

        <div>
          <label className="label" htmlFor="tp-types">Column types <span className="text-slate-400">(optional, JSON)</span></label>
          <textarea id="tp-types" rows={5} className="input-mono"
            placeholder='{"amount":"NUMBER(12,2)","score":"FLOAT"}'
            value={columnTypes} onChange={(e) => setColumnTypes(e.target.value)} />
          {columnTypesError
            ? <div className="hint text-red-600">{columnTypesError}</div>
            : <div className="hint">Drives typed aggregate checks (sums, tolerances, value sets). Leave blank to compare structurally.</div>}
        </div>

        <div className="rounded-lg border border-line p-4">
          <label className="flex items-start gap-3 text-sm">
            <input type="checkbox" className="mt-1" checked={clientSort}
              onChange={(e) => setClientSort(e.target.checked)} />
            <span>
              <span className="font-medium text-ink">Client-side sort (collation-safe)</span>
              <div className="hint">
                Pull live sides without an <Mono>ORDER BY</Mono> and let the engine sort canonically.
                Use for engines whose collation can’t match the key order (Db2 z/OS EBCDIC,
                SQL Server CI/AI, Sybase/Teradata). Correctness is unchanged; the sorted side is
                held in memory. Ignored for file sources.
              </div>
            </span>
          </label>
        </div>

        <div className="flex items-center gap-2 border-t border-line pt-5">
          <button className="btn-primary" onClick={submit} disabled={saving}>
            {saving ? 'Saving…' : 'Create table pair'}
          </button>
          <Link className="btn-secondary" to={`/projects/${projectId}`}>Cancel</Link>
        </div>
      </div>
    </div>
  );
}

function cleanDescriptor(d) {
  const type = d.type;
  if (type === 'csv' || type === 'jsonl') return { type, path: (d.path || '').trim() };
  // Live: reference an encrypted connection profile + the fully-qualified table.
  const out = { type };
  if (d.connectionProfileId) out.connectionProfileId = d.connectionProfileId;
  if (d.table) out.table = d.table.trim();
  return out;
}

function DescriptorFields({ title, descriptor, onChange, profiles = [] }) {
  const t = TYPES.find((x) => x.type === descriptor.type) || TYPES[0];
  const matching = profiles.filter((p) => String(p.type).toLowerCase() === String(descriptor.type).toLowerCase());
  return (
    <fieldset className="rounded-lg border border-line p-4">
      <legend className="eyebrow px-1">{title}</legend>
      <label className="label" htmlFor={`${title}-type`}>Type</label>
      <select
        id={`${title}-type`}
        className="select"
        value={descriptor.type}
        onChange={(e) => onChange({ ...descriptor, type: e.target.value })}
      >
        {TYPES.map((x) => (
          <option key={x.type} value={x.type}>{x.label}{x.ready ? '' : ' — not enabled'}</option>
        ))}
      </select>

      {t.file ? (
        <>
          <label className="label mt-3" htmlFor={`${title}-path`}>File path</label>
          <input
            id={`${title}-path`}
            className="input-mono"
            placeholder="./data/source.csv"
            value={descriptor.path || ''}
            onChange={(e) => onChange({ ...descriptor, path: e.target.value })}
          />
          <div className="hint">Relative to the repo root (or set <Mono>MAP_DATA_ROOT</Mono>).</div>
        </>
      ) : (
        <>
          <label className="label mt-3" htmlFor={`${title}-profile`}>Connection profile</label>
          <select
            id={`${title}-profile`}
            className="select"
            value={descriptor.connectionProfileId || ''}
            onChange={(e) => onChange({ ...descriptor, connectionProfileId: e.target.value })}
            disabled={!t.ready}
          >
            <option value="">{matching.length ? 'Select a profile…' : `No ${t.label.replace(/ \(live\)$/, '')} profiles yet`}</option>
            {matching.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          {matching.length === 0 && (
            <div className="hint">
              <Link className="text-brand hover:underline" to="/connections">Create a connection profile</Link>{' '}
              to use a live {t.label.replace(/ \(live\)$/, '')} source.
            </div>
          )}

          <label className="label mt-3" htmlFor={`${title}-table`}>Table</label>
          <input
            id={`${title}-table`}
            className="input-mono"
            placeholder="RAW.PUBLIC.ORDERS"
            value={descriptor.table || ''}
            onChange={(e) => onChange({ ...descriptor, table: e.target.value })}
            disabled={!t.ready}
          />
          {t.ready
            ? <div className="hint">Pick a saved connection profile and the fully-qualified table. The run executes on the worker.</div>
            : <div className="hint text-amber-700">{t.label.replace(/ \(live\)$/, '')} is not enabled yet — the engine ships the connector; it’s a one-line flip in the API.</div>}
        </>
      )}
    </fieldset>
  );
}

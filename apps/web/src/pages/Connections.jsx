// pages/Connections.jsx — manage live-warehouse connection profiles. A profile
// holds the credentials a live run uses; secrets are envelope-encrypted at rest
// and never returned (every value shown here is the redaction marker). Create a
// profile here, then pick it as a source/target when defining a table pair.
//
// The field set per warehouse is a convenience template; anything extra can be
// added via the Advanced (JSON) box. Secret-looking keys (password, token, …)
// are encrypted server-side regardless of which box they came from.
import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { CONNECTION_TYPES } from '@map/shared';
import { api } from '../api.js';
import { PageHeader, Spinner, ErrorBox, Empty, Mono } from '../components/ui.jsx';

const LIVE = CONNECTION_TYPES.filter((t) => t.live);

// Per-warehouse field templates. `secret:true` renders a password input and is
// encrypted at rest. These mirror each connector's documented connect options.
const FIELDS = {
  databricks: [
    { key: 'host', label: 'Host', placeholder: 'adb-1234.7.azuredatabricks.net' },
    { key: 'http_path', label: 'HTTP path', placeholder: '/sql/1.0/warehouses/abc' },
    { key: 'token', label: 'Access token', secret: true },
  ],
  snowflake: [
    { key: 'account', label: 'Account', placeholder: 'orgname-account' },
    { key: 'username', label: 'Username' },
    { key: 'password', label: 'Password', secret: true },
    { key: 'warehouse', label: 'Warehouse', placeholder: 'COMPUTE_WH' },
    { key: 'database', label: 'Database' },
    { key: 'schema', label: 'Schema', placeholder: 'PUBLIC' },
    { key: 'role', label: 'Role (optional)' },
  ],
  oracle: [
    { key: 'user', label: 'User' },
    { key: 'password', label: 'Password', secret: true },
    { key: 'connectString', label: 'Connect string', placeholder: 'host:1521/service' },
  ],
  sqlserver: [
    { key: 'server', label: 'Server', placeholder: 'sql.example.net' },
    { key: 'database', label: 'Database' },
    { key: 'user', label: 'User' },
    { key: 'password', label: 'Password', secret: true },
    { key: 'port', label: 'Port (optional)', placeholder: '1433' },
  ],
  db2: [
    { key: 'hostname', label: 'Hostname' },
    { key: 'database', label: 'Database' },
    { key: 'uid', label: 'User id' },
    { key: 'pwd', label: 'Password', secret: true },
    { key: 'port', label: 'Port (optional)', placeholder: '50000' },
  ],
  odbc: [
    { key: 'connectionString', label: 'ODBC connection string', secret: true,
      placeholder: 'DSN=mydsn;UID=user;PWD=…' },
  ],
};

export default function Connections() {
  const [profiles, setProfiles] = useState(null);
  const [error, setError] = useState(null);
  const [showForm, setShowForm] = useState(false);

  const load = () => { setError(null); api.listConnectionProfiles().then(setProfiles, setError); };
  useEffect(load, []);

  return (
    <div>
      <PageHeader
        eyebrow="Workspace"
        title="Connection profiles"
        actions={
          <button className="btn-primary" onClick={() => setShowForm((s) => !s)}>
            {showForm ? 'Cancel' : 'New connection'}
          </button>
        }
      >
        Credentials for a live warehouse. Secrets are encrypted at rest and never
        returned — only the redaction marker is shown. Pick a profile when you
        define a table pair.
      </PageHeader>

      <div className="mb-4"><ErrorBox error={error} /></div>

      {showForm && (
        <ConnectionForm
          onCreated={() => { setShowForm(false); load(); }}
          onCancel={() => setShowForm(false)}
        />
      )}

      {profiles === null ? (
        <Spinner label="Loading connections…" />
      ) : profiles.length === 0 ? (
        <Empty title="No connection profiles yet">
          Create one to run a verification against a live warehouse (Databricks,
          Snowflake, Oracle, SQL Server, Db2, or ODBC). CSV/JSONL pairs need none.
        </Empty>
      ) : (
        <div className="card overflow-hidden">
          <table className="tbl">
            <thead>
              <tr><th>Name</th><th>Type</th><th>Credentials</th><th>Fields</th></tr>
            </thead>
            <tbody>
              {profiles.map((p) => (
                <tr key={p.id}>
                  <td className="font-medium text-ink">{p.name}</td>
                  <td><span className="chip">{p.type}</span></td>
                  <td>
                    {p.hasCredentials
                      ? <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-xs text-emerald-700">encrypted</span>
                      : <span className="text-xs text-slate-400">none</span>}
                  </td>
                  <td className="text-xs text-slate-500">
                    {Object.keys(p.config || {}).filter((k) => k !== 'hasCredentials').join(', ') || '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ConnectionForm({ onCreated, onCancel }) {
  const [name, setName] = useState('');
  const [type, setType] = useState(LIVE[0]?.type || 'databricks');
  const [values, setValues] = useState({});
  const [advanced, setAdvanced] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const fields = FIELDS[type] || [];
  // Reset typed values when the warehouse type changes.
  const setField = (k, v) => setValues((s) => ({ ...s, [k]: v }));

  const advancedError = useMemo(() => {
    if (!advanced.trim()) return null;
    try { const o = JSON.parse(advanced); if (!o || typeof o !== 'object' || Array.isArray(o)) return 'Advanced must be a JSON object.'; return null; }
    catch { return 'Advanced must be valid JSON, e.g. {"authenticator":"SNOWFLAKE_JWT"}'; }
  }, [advanced]);

  const submit = async () => {
    setError(null);
    if (!name.trim()) { setError(new Error('A connection name is required.')); return; }
    if (advancedError) { setError(new Error(advancedError)); return; }

    const config = {};
    for (const f of fields) {
      const v = (values[f.key] ?? '').toString().trim();
      if (v) config[f.key] = v;
    }
    if (advanced.trim()) Object.assign(config, JSON.parse(advanced));

    setBusy(true);
    try {
      await api.createConnectionProfile({ name: name.trim(), type, config });
      onCreated?.();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card mb-6 space-y-5 p-6">
      <div className="eyebrow">New connection profile</div>
      <div className="mb-1"><ErrorBox error={error} /></div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label className="label" htmlFor="c-name">Name</label>
          <input id="c-name" className="input" placeholder="Prod Snowflake"
            value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </div>
        <div>
          <label className="label" htmlFor="c-type">Warehouse</label>
          <select id="c-type" className="select" value={type}
            onChange={(e) => { setType(e.target.value); setValues({}); }}>
            {LIVE.map((t) => (
              <option key={t.type} value={t.type}>{t.label}{t.ready ? '' : ' — not enabled'}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        {fields.map((f) => (
          <div key={f.key}>
            <label className="label" htmlFor={`c-${f.key}`}>
              {f.label}{f.secret && <span className="ml-1 text-[10px] uppercase tracking-wide text-amber-600">secret</span>}
            </label>
            <input
              id={`c-${f.key}`}
              type={f.secret ? 'password' : 'text'}
              className={f.secret ? 'input-mono' : 'input'}
              placeholder={f.placeholder || ''}
              autoComplete={f.secret ? 'new-password' : 'off'}
              value={values[f.key] ?? ''}
              onChange={(e) => setField(f.key, e.target.value)}
            />
          </div>
        ))}
      </div>

      <div>
        <label className="label" htmlFor="c-adv">Advanced <span className="text-slate-400">(optional JSON)</span></label>
        <textarea id="c-adv" rows={3} className="input-mono"
          placeholder='{"authenticator":"SNOWFLAKE_JWT","privateKeyPath":"/keys/sf.p8"}'
          value={advanced} onChange={(e) => setAdvanced(e.target.value)} />
        {advancedError
          ? <div className="hint text-red-600">{advancedError}</div>
          : <div className="hint">Merged into the config. Secret-looking keys (password, token, privateKey…) are encrypted at rest.</div>}
      </div>

      <div className="flex items-center gap-2 border-t border-line pt-4">
        <button className="btn-primary" onClick={submit} disabled={busy}>
          {busy ? 'Saving…' : 'Create connection'}
        </button>
        <button className="btn-secondary" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

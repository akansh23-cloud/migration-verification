// pages/Projects.jsx — list all verification projects and create new ones.
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.js';
import { PageHeader, Spinner, ErrorBox, Empty, When, Mono } from '../components/ui.jsx';

export default function Projects() {
  const [projects, setProjects] = useState(null);
  const [error, setError] = useState(null);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ name: '', description: '' });
  const [showForm, setShowForm] = useState(false);

  const load = () => {
    setError(null);
    api.listProjects().then(setProjects, setError);
  };
  useEffect(load, []);

  const submit = async () => {
    if (!form.name.trim()) return;
    setCreating(true);
    setError(null);
    try {
      await api.createProject({ name: form.name.trim(), description: form.description.trim() || undefined });
      setForm({ name: '', description: '' });
      setShowForm(false);
      load();
    } catch (e) {
      setError(e);
    } finally {
      setCreating(false);
    }
  };

  return (
    <div>
      <PageHeader
        eyebrow="Workspace"
        title="Projects"
        actions={
          <button className="btn-primary" onClick={() => setShowForm((s) => !s)}>
            {showForm ? 'Cancel' : 'New project'}
          </button>
        }
      >
        A project groups the table pairs you verify for a single migration and keeps their run history together.
      </PageHeader>

      <div className="mb-4"><ErrorBox error={error} /></div>

      {showForm && (
        <div className="card mb-6 p-5">
          <div className="eyebrow mb-3">Create project</div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="label" htmlFor="p-name">Name</label>
              <input
                id="p-name"
                className="input"
                placeholder="Acme warehouse cutover"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                autoFocus
              />
            </div>
            <div>
              <label className="label" htmlFor="p-desc">Description <span className="text-slate-400">(optional)</span></label>
              <input
                id="p-desc"
                className="input"
                placeholder="Migrating transactions to Snowflake"
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
              />
            </div>
          </div>
          <div className="mt-4 flex gap-2">
            <button className="btn-primary" onClick={submit} disabled={creating || !form.name.trim()}>
              {creating ? 'Creating…' : 'Create project'}
            </button>
            <button className="btn-secondary" onClick={() => setShowForm(false)}>Cancel</button>
          </div>
        </div>
      )}

      {projects === null ? (
        <Spinner label="Loading projects…" />
      ) : projects.length === 0 ? (
        <Empty title="No projects yet">
          Create your first project to start verifying a migration. Or run{' '}
          <Mono>npm run seed</Mono> to load the demo.
        </Empty>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {projects.map((p) => (
            <Link key={p.id} to={`/projects/${p.id}`} className="card block p-5 transition-colors hover:border-brand/40">
              <div className="flex items-start justify-between gap-3">
                <div className="font-semibold text-ink">{p.name}</div>
                <PassFail pass={p.stats.passCount} fail={p.stats.failCount} />
              </div>
              {p.description && <p className="mt-1 line-clamp-2 text-sm text-slate-500">{p.description}</p>}
              <div className="mt-4 flex items-center gap-4 text-xs text-slate-500">
                <span>{p.stats.tablePairCount} table pair{p.stats.tablePairCount === 1 ? '' : 's'}</span>
                <span>{p.stats.runCount} run{p.stats.runCount === 1 ? '' : 's'}</span>
              </div>
              <div className="mt-1 text-xs text-slate-400">
                {p.stats.latestRunAt ? <>Last run <When value={p.stats.latestRunAt} /></> : 'No runs yet'}
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

function PassFail({ pass, fail }) {
  if (!pass && !fail) return null;
  return (
    <div className="flex shrink-0 items-center gap-1.5 text-xs font-medium">
      {pass > 0 && <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-emerald-700">{pass} pass</span>}
      {fail > 0 && <span className="rounded bg-red-50 px-1.5 py-0.5 text-red-700">{fail} fail</span>}
    </div>
  );
}

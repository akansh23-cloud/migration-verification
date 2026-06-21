// tenancy.test.js
// 4. Multi-tenancy with HARD workspace isolation. Every project, table pair,
// run, finding, and connection profile belongs to exactly one workspace, and no
// query can cross that boundary: a scoped store fetching another workspace's row
// by id returns null, listings exclude it, and over HTTP the API answers 404 for
// another tenant's resources (and for an unknown workspace). The proof runs over
// BOTH drivers — SQLite and Postgres (pglite) — because isolation must hold
// regardless of which metadata backend is configured.

import { test } from 'node:test';
import assert from 'node:assert/strict';

// Fixed master key so connection-profile encryption is available in this file.
process.env.MAP_MASTER_KEY ||= Buffer.alloc(32, 11).toString('base64');

import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createServer } from '../src/server.js';
import { _resetKeyCache } from '../src/crypto.js';
import { createPgliteDriver } from './helpers/pglite-driver.js';

_resetKeyCache();

// The two backends under test. Each factory returns a fully-initialised driver
// (schema applied, default org/workspace seeded) exactly like openDb does.
const BACKENDS = [
  ['sqlite', () => openDb(':memory:')],
  ['postgres(pglite)', () => createPgliteDriver()],
];

// Populate one workspace with a full object graph and return the ids.
async function seedWorkspace(base, wsId, tag) {
  const store = base.forWorkspace(wsId);
  const project = await store.createProject({ name: `proj-${tag}` });
  const tp = await store.createTablePair(project.id, {
    name: `tp-${tag}`,
    source: { type: 'csv', path: 'packages/verification-engine/examples/source.csv' },
    target: { type: 'csv', path: 'packages/verification-engine/examples/target_broken.csv' },
    keyColumns: ['id'], rules: {},
  });
  const run = await store.createRun({ projectId: project.id, tablePairId: tp.id });
  await store.insertFindings(run.id, [
    { severity: 'high', type: 'MISMATCH', column: 'amount', message: `m-${tag}` },
  ]);
  const profile = await store.createConnectionProfile({
    name: `dbx-${tag}`, type: 'databricks', config: { host: 'h', http_path: '/p', token: `tok-${tag}` },
  });
  return { store, projectId: project.id, tpId: tp.id, runId: run.id, profileId: profile.id };
}

for (const [name, makeDriver] of BACKENDS) {
  test(`[${name}] a scoped store cannot read another workspace's rows`, async () => {
    const base = createStore(await makeDriver());

    // Two organizations, one workspace each (tenancy admin is unscoped).
    const orgA = await base.createOrganization({ name: 'Org A' });
    const orgB = await base.createOrganization({ name: 'Org B' });
    const wsA = await base.createWorkspace(orgA.id, { name: 'A' });
    const wsB = await base.createWorkspace(orgB.id, { name: 'B' });

    const A = await seedWorkspace(base, wsA.id, 'A');
    const B = await seedWorkspace(base, wsB.id, 'B');

    // A sees exactly its own project; B's is invisible by id and in listings.
    assert.equal((await A.store.getProject(B.projectId)), null, 'getProject across tenants must be null');
    const aProjects = await A.store.listProjects();
    assert.equal(aProjects.length, 1);
    assert.equal(aProjects[0].id, A.projectId);
    assert.ok(!aProjects.some((p) => p.id === B.projectId), 'listProjects must exclude other tenants');

    // Table pairs, runs, findings, connection profiles: all isolated.
    assert.equal(await A.store.getTablePair(B.tpId), null);
    assert.equal((await A.store.listTablePairs(B.projectId)).length, 0, 'cannot list B pairs even with B project id');
    assert.equal(await A.store.getRun(B.runId), null);
    assert.equal((await A.store.listRuns(B.projectId)).length, 0);
    assert.deepEqual(await A.store.listFindings(B.runId), [], 'findings of B are invisible to A');
    assert.equal(await A.store.getConnectionProfile(B.profileId), null);
    const aProfiles = await A.store.listConnectionProfiles();
    assert.ok(aProfiles.every((p) => p.id !== B.profileId), 'profile listing is workspace-scoped');

    // Symmetric: B cannot read A either.
    assert.equal(await B.store.getProject(A.projectId), null);
    assert.equal(await B.store.getRun(A.runId), null);
    assert.deepEqual(await B.store.listFindings(A.runId), []);
    assert.equal(await B.store.getConnectionProfile(A.profileId), null);

    // Each workspace still sees its own findings (isolation, not erasure).
    assert.equal((await A.store.listFindings(A.runId)).length, 1);
    assert.equal((await B.store.listFindings(B.runId)).length, 1);

    await base.driver.close();
  });

  test(`[${name}] the HTTP API isolates tenants by X-Workspace-Id and 404s across the boundary`, async () => {
    const base = createStore(await makeDriver());
    const app = createServer(base);
    const srv = await new Promise((r) => { const x = app.listen(0, () => r(x)); });
    try {
      const root = `http://127.0.0.1:${srv.address().port}`;
      const J = async (p, { method = 'GET', ws, body } = {}) => {
        const headers = { 'Content-Type': 'application/json' };
        if (ws) headers['X-Workspace-Id'] = ws;
        const r = await fetch(root + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
        let parsed = null; try { parsed = await r.json(); } catch { /* no body */ }
        return { status: r.status, body: parsed };
      };

      // Create two organizations + a workspace in each (base-store routes).
      const orgA = (await J('/api/organizations', { method: 'POST', body: { name: 'Org A' } })).body;
      const orgB = (await J('/api/organizations', { method: 'POST', body: { name: 'Org B' } })).body;
      const wsA = (await J(`/api/organizations/${orgA.id}/workspaces`, { method: 'POST', body: { name: 'A' } })).body;
      const wsB = (await J(`/api/organizations/${orgB.id}/workspaces`, { method: 'POST', body: { name: 'B' } })).body;
      assert.ok(wsA.id && wsB.id && wsA.id !== wsB.id);

      // Project + table pair + run created under workspace B (header selects it).
      const projB = (await J('/api/projects', { method: 'POST', ws: wsB.id, body: { name: 'B-proj' } })).body;
      assert.equal(projB.workspaceId, wsB.id);
      const tpB = (await J(`/api/projects/${projB.id}/table-pairs`, {
        method: 'POST', ws: wsB.id,
        body: {
          name: 'b-pair',
          source: { type: 'csv', path: 'packages/verification-engine/examples/source.csv' },
          target: { type: 'csv', path: 'packages/verification-engine/examples/target_broken.csv' },
          keyColumns: ['id'], rules: {},
        },
      })).body;
      const runB = (await J(`/api/table-pairs/${tpB.id}/runs`, { method: 'POST', ws: wsB.id, body: {} })).body;
      assert.equal(runB.status, 'pending');

      // A separate project under the DEFAULT workspace (no header).
      const projDefault = (await J('/api/projects', { method: 'POST', body: { name: 'default-proj' } })).body;

      // --- cross-tenant reads with header A must 404 / exclude ---
      assert.equal((await J(`/api/projects/${projB.id}`, { ws: wsA.id })).status, 404);
      assert.equal((await J(`/api/runs/${runB.id}`, { ws: wsA.id })).status, 404);
      // table pairs are nested under a project; A doesn't have B's project
      assert.equal((await J(`/api/projects/${projB.id}/table-pairs`, { ws: wsA.id })).status, 404);
      // posting a run on B's table pair from A: the pair isn't visible -> 404
      assert.equal((await J(`/api/table-pairs/${tpB.id}/runs`, { method: 'POST', ws: wsA.id, body: {} })).status, 404);

      // A's project listing is empty; default's excludes B; B's excludes default.
      assert.deepEqual((await J('/api/projects', { ws: wsA.id })).body, []);
      const defList = (await J('/api/projects')).body; // default workspace
      assert.ok(defList.some((p) => p.id === projDefault.id));
      assert.ok(!defList.some((p) => p.id === projB.id), 'default workspace must not see B');
      const bList = (await J('/api/projects', { ws: wsB.id })).body;
      assert.ok(bList.some((p) => p.id === projB.id));
      assert.ok(!bList.some((p) => p.id === projDefault.id), 'B must not see the default workspace');

      // B can read its own resources.
      assert.equal((await J(`/api/projects/${projB.id}`, { ws: wsB.id })).status, 200);
      assert.equal((await J(`/api/runs/${runB.id}`, { ws: wsB.id })).status, 200);

      // --- an unknown workspace id is rejected (never falls through) ---
      assert.equal((await J('/api/projects', { ws: 'ws_does_not_exist' })).status, 404);
      assert.equal((await J(`/api/projects/${projB.id}`, { ws: 'ws_does_not_exist' })).status, 404);
    } finally { srv.close(); }
  });
}

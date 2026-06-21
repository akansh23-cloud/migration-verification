// engine-api.test.js
// Tests for the packaged engine surface that the platform depends on:
//   * runReconciliation returns the documented flat shape and writes artifacts
//   * manifest.json is well-formed and carries the evidence + rules hashes
//   * the evidence hash is STABLE across identical runs (audit reproducibility)
//   * findings are derived from the engine output (never invented)
//   * the evidence artifacts contain no fabricated verdict path (engine-owned)
//
// These complement — they do not replace — the engine's own unit tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  runReconciliation,
  arraySource,
  deriveFindings,
  evidenceHash,
  buildManifest,
  ENGINE_VERSION,
} from '../index.js';

const colTypes = {
  id: 'NUMBER(10)',
  name: 'VARCHAR(40)',
  balance: 'NUMBER(12,2)',
};
const COLS = ['id', 'name', 'balance'];

function rows(n, mutate) {
  const out = [];
  for (let i = 1; i <= n; i++) out.push({ id: String(i), name: `user_${i}`, balance: (i * 1.25).toFixed(2) });
  if (mutate) mutate(out);
  return out;
}

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'map-engine-'));
}

test('runReconciliation returns the documented flat shape and writes 3 artifacts', async () => {
  const dir = tmpdir();
  const src = rows(50);
  const tgt = rows(50, (r) => { r[10].name = 'tampered'; });
  const res = await runReconciliation({
    source: arraySource(src, COLS, 'src.csv'),
    target: arraySource(tgt, COLS, 'tgt.csv'),
    keyColumns: ['id'],
    rules: { columnTypes: colTypes },
    outputDir: dir,
    runId: 'run-shape',
  });

  for (const k of [
    'runId', 'verdict', 'sourceRowCount', 'targetRowCount', 'matchedRows',
    'mismatchedRows', 'missingRows', 'extraRows', 'aggregateFailures',
    'findings', 'reportHtmlPath', 'evidenceJsonPath', 'manifestPath',
  ]) {
    assert.ok(k in res, `missing key ${k}`);
  }
  assert.equal(res.verdict, 'FAIL');
  assert.equal(res.sourceRowCount, 50);
  assert.equal(res.targetRowCount, 50);
  assert.equal(res.mismatchedRows, 1);
  assert.ok(Array.isArray(res.findings) && res.findings.length >= 1);

  assert.ok(fs.existsSync(path.join(dir, 'run-shape', 'reconciliation.json')));
  assert.ok(fs.existsSync(path.join(dir, 'run-shape', 'report.html')));
  assert.ok(fs.existsSync(path.join(dir, 'run-shape', 'manifest.json')));
});

test('manifest.json is well-formed and carries hashes + identity', async () => {
  const dir = tmpdir();
  const data = rows(20);
  const res = await runReconciliation({
    source: arraySource(data, COLS, 'a'),
    target: arraySource(data.map((x) => ({ ...x })), COLS, 'b'),
    keyColumns: ['id'],
    rules: { columnTypes: colTypes },
    outputDir: dir,
    runId: 'run-manifest',
  });
  const manifest = JSON.parse(fs.readFileSync(res.manifestPath, 'utf8'));
  assert.equal(manifest.runId, 'run-manifest');
  assert.equal(manifest.engineVersion, ENGINE_VERSION);
  assert.equal(manifest.verdict, 'PASS');
  assert.deepEqual(manifest.keyColumns, ['id']);
  assert.equal(manifest.sourceName, 'a');
  assert.equal(manifest.targetName, 'b');
  assert.match(manifest.evidenceHash, /^sha256:[0-9a-f]{64}$/);
  assert.match(manifest.rulesHash, /^sha256:[0-9a-f]{64}$/);
  assert.ok(manifest.startedAt && manifest.completedAt);
});

test('evidence hash is STABLE across identical runs (reproducible)', async () => {
  const dir1 = tmpdir();
  const dir2 = tmpdir();
  const src = rows(40);
  const tgt = rows(40, (r) => { r[3].balance = '0.00'; }); // a real, deterministic defect
  const cfg = { keyColumns: ['id'], rules: { columnTypes: colTypes } };

  const a = await runReconciliation({ ...cfg, source: arraySource(src, COLS, 's'), target: arraySource(tgt, COLS, 't'), outputDir: dir1, runId: 'r1' });
  // tiny delay so wall-clock fields differ; the hash must NOT
  await new Promise((r) => setTimeout(r, 5));
  const b = await runReconciliation({ ...cfg, source: arraySource(src, COLS, 's'), target: arraySource(tgt, COLS, 't'), outputDir: dir2, runId: 'r2' });

  assert.equal(a.evidenceHash, b.evidenceHash, 'identical inputs must yield identical evidence hash');
  assert.equal(a.rulesHash, b.rulesHash);
  // and the start times genuinely differed, proving volatility was stripped
  assert.notEqual(a.startedAt, b.startedAt);
});

test('evidence hash CHANGES when the data changes', async () => {
  const dir = tmpdir();
  const clean = rows(30);
  const a = await runReconciliation({ source: arraySource(clean, COLS, 's'), target: arraySource(clean.map((x) => ({ ...x })), COLS, 't'), keyColumns: ['id'], rules: { columnTypes: colTypes }, outputDir: dir, runId: 'c1' });
  const broken = rows(30, (r) => { r[0].name = 'x'; });
  const b = await runReconciliation({ source: arraySource(clean, COLS, 's'), target: arraySource(broken, COLS, 't'), keyColumns: ['id'], rules: { columnTypes: colTypes }, outputDir: dir, runId: 'c2' });
  assert.notEqual(a.evidenceHash, b.evidenceHash);
});

test('deriveFindings projects engine output without inventing severities', () => {
  const result = {
    aggregate: { checks: [
      { check: 'row_count', verdict: 'PASS' },
      { check: 'sum', column: 'balance', verdict: 'FAIL', source: '10', target: '9', detail: 'SUM differs' },
    ] },
    keyedDiff: { exemplars: { mismatched: [], missingInTarget: ['id=7'], extraInTarget: [] } },
    diagnosis: { exemplars: [
      { key: 'id=3', findings: [{ column: 'name', class: 'CASE_DIVERGENCE', severity: 'low', source: 'AB', target: 'ab', detail: 'case' }] },
    ] },
  };
  const findings = deriveFindings(result);
  const types = findings.map((f) => f.type);
  assert.ok(types.includes('AGGREGATE_SUM'));
  assert.ok(types.includes('ROW_MISSING_IN_TARGET'));
  assert.ok(types.includes('CASE_DIVERGENCE'));
  // ordering: high severity (missing/agg) before low (case)
  assert.equal(findings[findings.length - 1].type, 'CASE_DIVERGENCE');
});

test('buildManifest is a pure projection of the engine verdict', () => {
  const result = { verdict: 'WARN', meta: { generatedAt: 'now' }, timings: { totalMs: 1 } };
  const m = buildManifest({ runId: 'x', engineVersion: '1.0.0', startedAt: 'a', completedAt: 'b', sourceName: 's', targetName: 't', keyColumns: ['id'], effectiveRules: { key: ['id'] }, result });
  assert.equal(m.verdict, 'WARN');
  assert.equal(m.evidenceHash, evidenceHash(result));
});

test('runReconciliation threads schema-drift + assertions from rules to the result', async () => {
  const dir = tmpdir();
  // target drops `balance` and adds `created_at` => drift; also a negative
  // balance on a kept column would break an assertion, but balance is dropped,
  // so assert on `name` instead via a row rule.
  const src = rows(40);
  const tgt = rows(40, (r) => { r[5].name = ''; }).map((x) => ({ id: x.id, name: x.name, created_at: '2026' }));
  const res = await runReconciliation({
    source: arraySource(src, COLS, 'src.csv'),
    target: arraySource(tgt, ['id', 'name', 'created_at'], 'tgt.csv'),
    keyColumns: ['id'],
    rules: {
      columnTypes: { id: 'NUMBER(10)', name: 'VARCHAR(40)', created_at: 'VARCHAR(8)' },
      assertions: [{ type: 'row_assertion', side: 'target', column: 'name', op: 'not_null', severity: 'high' }],
    },
    outputDir: dir,
    runId: 'run-rules',
  });
  // schema drift present in the raw result + as findings
  assert.ok(res.result.schema, 'schema block present in raw result');
  assert.equal(res.result.schema.counts.dropped, 1); // balance
  assert.equal(res.result.schema.counts.added, 1);   // created_at
  // the assertion was evaluated and failed (empty name)
  assert.ok(res.result.assertions, 'assertions evaluated');
  assert.equal(res.result.assertions.failed, 1);
  // verdict escalated to FAIL (dropped column and/or failed assertion)
  assert.equal(res.verdict, 'FAIL');
  const findings = deriveFindings(res.result);
  assert.ok(findings.some((f) => f.type === 'SCHEMA_DRIFT_COLUMN_DROPPED'));
  assert.ok(findings.some((f) => f.type === 'ASSERTION_ROW'));
});

test('runReconciliation evidence hash stays stable with rules-driven assertions (reproducible)', async () => {
  const dir = tmpdir();
  const src = rows(60);
  const tgt = rows(60);
  const mk = (runId) => runReconciliation({
    source: arraySource(src, COLS, 'src.csv'),
    target: arraySource(tgt.map((x) => ({ ...x })), COLS, 'tgt.csv'),
    keyColumns: ['id'],
    rules: {
      columnTypes: colTypes,
      assertions: [{ type: 'aggregate_assertion', side: 'target', column: 'balance', agg: 'sum', op: '<=', value: 1e9 }],
      now: '2026-01-01T00:00:00.000Z',
    },
    outputDir: dir,
    runId,
  });
  const a = await mk('run-a');
  const b = await mk('run-b');
  assert.equal(evidenceHash(a.result), evidenceHash(b.result));
});

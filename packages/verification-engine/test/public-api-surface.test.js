// public-api-surface.test.js
// FREEZES the engine's public API surface. The exports that external consumers
// and the offline verifier may rely on (documented in API.md, "Stable / public")
// must (a) actually be exported by index.js with the expected type and (b) be
// named in API.md — so the contract and the documentation cannot silently drift.
//
// This is a contract test, not a behaviour test: it asserts the surface EXISTS
// and is documented, not what it computes (the engine's own unit tests cover
// behaviour). Removing or renaming a public export, or dropping it from API.md,
// fails here on purpose — that is what "frozen" means.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as engine from '../index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const API_MD = fs.readFileSync(path.join(PKG_ROOT, 'API.md'), 'utf8');

// The frozen public surface: name -> expected typeof. Mirrors API.md
// "Stable / public". Keep this list and API.md in lockstep.
const PUBLIC_SURFACE = {
  // versioning
  ENGINE_VERSION: 'string',
  // reconciliation — orchestration & engines
  runReconciliation: 'function',
  reconcile: 'function',
  mergeJoinReconcile: 'function',
  partitionedReconcile: 'function',
  // evidence & offline verification
  evidenceHash: 'function',
  verifyEvidenceSignature: 'function',
  publicKeyFromString: 'function',
  RECONCILIATION_FILE: 'string',
  SIGNATURE_FILE: 'string',
  // sources & the connector contract
  csvSource: 'function',
  jsonlSource: 'function',
  arraySource: 'function',
  sourceFromPath: 'function',
  sqlSource: 'function',
  arrayConnector: 'function',
};

test('every frozen public export exists on index.js with the right type', () => {
  for (const [name, kind] of Object.entries(PUBLIC_SURFACE)) {
    assert.ok(name in engine, `public export missing from index.js: ${name}`);
    assert.equal(typeof engine[name], kind, `public export ${name} should be ${kind}, got ${typeof engine[name]}`);
  }
});

test('the file-name constants hold their frozen values', () => {
  assert.equal(engine.RECONCILIATION_FILE, 'reconciliation.json');
  assert.equal(engine.SIGNATURE_FILE, 'signature.json');
});

test('ENGINE_VERSION matches package.json (manifests record the producing engine)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
  assert.equal(engine.ENGINE_VERSION, pkg.version);
});

test('every frozen public export is documented in API.md (docs cannot drift from code)', () => {
  const undocumented = Object.keys(PUBLIC_SURFACE).filter((name) => !API_MD.includes(name));
  assert.deepEqual(undocumented, [], `public exports missing from API.md: ${undocumented.join(', ')}`);
});

test('API.md documents the package entry points and the connector contract', () => {
  for (const needle of [
    '@map/verification-engine',          // the `.` entry
    '@map/verification-engine/report',   // the report subpath
    'bin/verify-evidence',               // the offline CLI
    'Connector = {',                     // the frozen connector contract block
    'query(sqlText',                     // its required method
    'RowSource',                         // the data contract
  ]) {
    assert.ok(API_MD.includes(needle), `API.md should document: ${needle}`);
  }
});

// import-isolation.test.js
// THE ISOLATION GATE. Proves the verification engine + offline verifier load
// with ZERO cloud/app/warehouse dependencies, and fails the moment one is
// introduced at module-load time.
//
// Two complementary mechanisms:
//
//   1) BEHAVIOURAL (primary): a child Node process registers an ESM `resolve`
//      loader hook that records every specifier the loader resolves, then it
//      `import()`s the engine's public entry (index.js). Because the lazy
//      warehouse drivers are imported via *call-time* `import()` inside
//      uncalled connector factories, they never resolve — so the recorded graph
//      is exactly the module-load closure. We assert that closure contains no
//      forbidden specifier and, more strongly, NO bare npm dependency at all
//      (the engine is pure `node:` built-ins + its own `src/**`). index.js's
//      static closure is a superset of both CLI entrypoints' static closures
//      (reconcile.js imports only ../index.js; verify-evidence.js imports only
//      ../src/signature.js, which index.js also imports), so loading index.js
//      covers the bins' load-time imports too.
//
//   2) STATIC (belt-and-suspenders): a comment/string-aware scanner extracts the
//      *static* import/export-from specifiers (NOT dynamic `import()`) from both
//      CLI entrypoints and asserts each is a Node built-in or a relative import
//      into this package — catching a newly-added static `import` of express/pg
//      in a bin without executing it. The same scanner powers negative controls
//      proving the gate trips on a forbidden static import and ignores lazy
//      `import()` and look-alikes inside comments/strings.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { builtinModules } from 'node:module';
import { execFileSync } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, '..');
const ENGINE_INDEX = path.join(PKG_ROOT, 'index.js');

// Dependencies that must NEVER be in the engine's module-load graph. Named for
// legible failures; the structural "no bare npm dep" rule below is the catch-all.
const FORBIDDEN = new Set([
  // the app / server / metadata layers
  'express', 'pg', 'pg-cursor', '@electric-sql/pglite',
  // sibling workspaces (the engine must not load the API or shared at module load)
  '@map/api', '@map/shared',
  // live warehouse drivers — every one is optional + lazily imported at call time
  'snowflake-sdk', '@databricks/sql', 'oracledb', 'mssql', 'tedious',
  'ibm_db', 'odbc', '@google-cloud/bigquery', 'trino-client',
]);

// The engine is pure node + relative imports, so nothing bare is allowed.
const ALLOWED_BARE = new Set([]);

const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

function classify(specifier) {
  if (specifier.startsWith('node:') || BUILTINS.has(specifier)) return 'builtin';
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('file:')) return 'relative';
  return 'bare';
}

// --- 1) behavioural: record the real module-load resolution graph ----------

// A tiny child program that registers a resolve-recording loader hook, imports
// the engine entry, and prints every { specifier, url } the loader resolved.
function recordModuleLoadGraph(entryFileUrl) {
  const child = `
import { register } from 'node:module';
import { MessageChannel } from 'node:worker_threads';

const hook = \`
let PORT;
export async function initialize(data) { PORT = data && data.port; }
export async function resolve(specifier, context, next) {
  // Record the specifier even if resolution later fails, so a forbidden import
  // that is not installed is still flagged as a violation rather than surfacing
  // as an opaque module-not-found error.
  try {
    const result = await next(specifier, context);
    if (PORT) PORT.postMessage({ specifier, url: (result && result.url) || null });
    return result;
  } catch (e) {
    if (PORT) PORT.postMessage({ specifier, url: null });
    throw e;
  }
}
\`;
const hookUrl = 'data:text/javascript,' + encodeURIComponent(hook);

const { port1, port2 } = new MessageChannel();
const seen = [];
port1.on('message', (m) => seen.push(m));
register(hookUrl, import.meta.url, { data: { port: port2 }, transferList: [port2] });

// Always flush the recorded graph, even if loading the entry throws (e.g. a
// newly-introduced forbidden import that is not installed) — the parent judges.
try {
  await import(${JSON.stringify(entryFileUrl)});
} catch { /* recorded above; the parent's assertions report the violation */ }
await new Promise((r) => setTimeout(r, 50)); // let the port flush
port1.close();

const uniq = new Map();
for (const e of seen) uniq.set(e.specifier + '\\u0000' + (e.url || ''), e);
process.stdout.write(JSON.stringify([...uniq.values()]));
`;
  // Run from a temp file to avoid any shell-quoting hazards with -e.
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'map-isolation-')), 'record.mjs');
  fs.writeFileSync(tmp, child);
  try {
    const out = execFileSync(process.execPath, [tmp], {
      cwd: PKG_ROOT,
      encoding: 'utf8',
      // Empty NODE_PATH so nothing can be resolved from an ambient global dir;
      // the engine must stand on Node built-ins + its own files alone.
      env: { ...process.env, NODE_PATH: '' },
    });
    return JSON.parse(out);
  } finally {
    fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  }
}

test('engine module-load graph contains NO cloud/app/warehouse dependency', () => {
  const graph = recordModuleLoadGraph(pathToFileURL(ENGINE_INDEX).href);
  assert.ok(graph.length > 0, 'recorded an empty graph — the recorder did not run');

  const engineDir = fs.realpathSync(PKG_ROOT);
  const violations = [];

  for (const { specifier, url } of graph) {
    // (a) explicit forbidden specifier
    if (FORBIDDEN.has(specifier)) {
      violations.push(`forbidden dependency imported at module load: ${specifier}`);
      continue;
    }
    // (b) structural: any bare (npm) specifier outside the empty allowlist
    const kind = classify(specifier);
    if (kind === 'bare' && !ALLOWED_BARE.has(specifier)) {
      violations.push(`unexpected npm dependency at module load: ${specifier}`);
      continue;
    }
    // (c) a resolved file must live inside this package — catches a relative
    //     escape into apps/* or another workspace.
    if (url && url.startsWith('file:')) {
      const p = fs.realpathSync(fileURLToPath(url));
      if (!(p === engineDir || p.startsWith(engineDir + path.sep))) {
        violations.push(`module-load import resolved OUTSIDE the engine package: ${specifier} -> ${p}`);
      }
    }
  }

  assert.deepEqual(violations, [], `import-isolation violations:\n  - ${violations.join('\n  - ')}`);
});

test('engine module-load graph is exclusively node built-ins + this package', () => {
  // The positive statement of the same guarantee: every resolved specifier is a
  // built-in or relative, and every bare specifier set is empty.
  const graph = recordModuleLoadGraph(pathToFileURL(ENGINE_INDEX).href);
  const bare = [...new Set(graph.map((e) => e.specifier).filter((s) => classify(s) === 'bare'))].sort();
  assert.deepEqual(bare, [], `engine loads bare npm dependencies: ${bare.join(', ')}`);

  // Sanity: the closure actually pulled the engine in (not a no-op import).
  const urls = graph.map((e) => e.url || '');
  assert.ok(urls.some((u) => u.endsWith('/src/reconcile.js')), 'expected reconcile.js in the load graph');
  assert.ok(urls.some((u) => u.endsWith('/src/signature.js')), 'expected signature.js (verifier) in the load graph');
});

// --- 2) static: scan the CLI entrypoints without executing them ------------

// Strip // and /* */ comments to spaces while skipping over string/template
// literals (so a // or /* inside a string is not mistaken for a comment).
function stripComments(src) {
  let out = '';
  let state = 'code'; // code | line | block | sq | dq | tpl
  for (let i = 0; i < src.length; i++) {
    const c = src[i], d = src[i + 1];
    if (state === 'code') {
      if (c === '/' && d === '/') { state = 'line'; out += '  '; i++; continue; }
      if (c === '/' && d === '*') { state = 'block'; out += '  '; i++; continue; }
      if (c === "'") { state = 'sq'; out += c; continue; }
      if (c === '"') { state = 'dq'; out += c; continue; }
      if (c === '`') { state = 'tpl'; out += c; continue; }
      out += c; continue;
    }
    if (state === 'line') { if (c === '\n') { state = 'code'; out += c; } else out += ' '; continue; }
    if (state === 'block') {
      if (c === '*' && d === '/') { state = 'code'; out += '  '; i++; continue; }
      out += (c === '\n' ? '\n' : ' '); continue;
    }
    // inside a string/template literal: copy verbatim, honour escapes
    out += c;
    if (c === '\\') { out += (d ?? ''); i++; continue; }
    if (state === 'sq' && c === "'") state = 'code';
    else if (state === 'dq' && c === '"') state = 'code';
    else if (state === 'tpl' && c === '`') state = 'code';
  }
  return out;
}

// Static import/export-from specifiers ONLY. Dynamic `import('x')` is call-time
// (where lazy drivers legitimately live) and is intentionally NOT matched.
function extractStaticImports(src) {
  const code = stripComments(src);
  const specs = new Set();
  const reFrom = /(?:^|[\s;}])(?:import|export)\b[^;]*?\bfrom\s*(['"])([^'"]+)\1/g; // import/export ... from 'x'
  const reBare = /(?:^|[\s;])import\s*(['"])([^'"]+)\1/g;                           // side-effect import 'x'
  let m;
  while ((m = reFrom.exec(code))) specs.add(m[2]);
  while ((m = reBare.exec(code))) specs.add(m[2]);
  return [...specs];
}

const CLI_ENTRYPOINTS = ['bin/reconcile.js', 'bin/verify-evidence.js'];

test('CLI entrypoints statically import only node built-ins + this package', () => {
  for (const rel of CLI_ENTRYPOINTS) {
    const src = fs.readFileSync(path.join(PKG_ROOT, rel), 'utf8');
    for (const spec of extractStaticImports(src)) {
      assert.ok(!FORBIDDEN.has(spec), `${rel} statically imports a forbidden dependency: ${spec}`);
      const kind = classify(spec);
      assert.ok(
        kind === 'builtin' || kind === 'relative',
        `${rel} statically imports an unexpected dependency: ${spec} (${kind})`,
      );
    }
  }
});

test('the gate trips on a forbidden static import and ignores call-time import()', () => {
  // Negative controls proving the scanner + classifier actually catch a cloud
  // dep — and only a *static* one.
  const flagged = (src) =>
    extractStaticImports(src).filter((s) => FORBIDDEN.has(s) || classify(s) === 'bare');

  assert.deepEqual(flagged(`import x from 'express';`), ['express'], 'must flag a static express import');
  assert.deepEqual(flagged(`export { y } from 'pg';`), ['pg'], 'must flag a static pg re-export');
  assert.deepEqual(flagged(`const m = await import('snowflake-sdk');`), [], 'must ignore a call-time import()');
  assert.deepEqual(
    flagged(`// import bad from 'oracledb'\nconst s = "import z from 'odbc'";\n`),
    [],
    'must ignore look-alikes inside comments and strings',
  );
});

// http-hardening.test.js
// Production HTTP hardening: a CORS allow-list (locked deployments only reflect
// approved origins) and always-on, dependency-free security headers. The dev
// default stays open so the demo and the Vite dev server are unaffected.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createServer } from '../src/server.js';

async function serve(options) {
  const store = createStore(await openDb(':memory:'));
  const app = createServer(store, options);
  const srv = await new Promise((r) => { const x = app.listen(0, () => r(x)); });
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}

test('locked CORS reflects an allowed origin and withholds ACAO from others', async () => {
  const { srv, base } = await serve({ corsAllowAll: false, corsOrigins: ['https://app.example.com'] });
  try {
    const ok = await fetch(base + '/api/health', { headers: { Origin: 'https://app.example.com' } });
    assert.equal(ok.headers.get('access-control-allow-origin'), 'https://app.example.com');
    assert.equal(ok.headers.get('vary'), 'Origin');

    const blocked = await fetch(base + '/api/health', { headers: { Origin: 'https://evil.example.com' } });
    // No ACAO header -> a browser blocks the cross-origin read.
    assert.equal(blocked.headers.get('access-control-allow-origin'), null);
    // The request itself still succeeds for non-browser callers.
    assert.equal(blocked.status, 200);
  } finally { srv.close(); }
});

test('open CORS (dev default) reflects any origin', async () => {
  const { srv, base } = await serve({ corsAllowAll: true });
  try {
    const res = await fetch(base + '/api/health', { headers: { Origin: 'http://localhost:5173' } });
    assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  } finally { srv.close(); }
});

test('security headers are always present', async () => {
  const { srv, base } = await serve({});
  try {
    const res = await fetch(base + '/api/health');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    // x-powered-by is disabled in the app factory.
    assert.equal(res.headers.get('x-powered-by'), null);
  } finally { srv.close(); }
});

test('HSTS is sent only when enabled', async () => {
  const { srv, base } = await serve({});
  try {
    const res = await fetch(base + '/api/health');
    // Default config: MAP_HSTS unset -> no HSTS on a plain-HTTP listener.
    assert.equal(res.headers.get('strict-transport-security'), null);
  } finally { srv.close(); }
});

// test/webhooks.test.js
// The outbound event bus + the outbound redaction layer. Layers, none of which
// may touch the deterministic engine:
//
//   (A) REDACTION (pure): exemplars masked to hashed tokens by default; raw only
//       with the per-workspace opt-in; secret-named fields always stripped.
//   (B) EMIT + DELIVER (store, no server): a terminal run emits a SIGNED event a
//       recipient can verify; emission + delivery are idempotent (deterministic
//       event ids + unique idempotency keys; a retried delivery never duplicates
//       a logical delivery); failed deliveries retry with backoff then exhaust.
//   (C) HTTP with auth ON: subscription management + the reveal opt-in are
//       RBAC-gated (subscription:manage, owner/admin) and audited; read is open
//       to any subscription:read role; an end-to-end run emits a signed, masked
//       webhook the (captured) recipient verifies, recorded in the delivery log.
//
// Harness import first so the auth/master secrets are set before config loads.

import { freshAuthApp, provision, addMember, completedRun } from './_harness4.js';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { processNextRun } from '../src/worker.js';
import { emitRunEvents, processDueDeliveries, EVENT_TYPES } from '../src/events.js';
import { getPublicKeyInfo, verifyMessageSignature } from '../src/signing.js';
import { maskExemplar, buildRunEventPayload, REVEAL_MASKED, REVEAL_REVEALED } from '../src/outbound.js';

const PAIR = {
  name: 'pair',
  source: { type: 'csv', path: 'packages/verification-engine/examples/source.csv' },
  target: { type: 'csv', path: 'packages/verification-engine/examples/target_broken.csv' },
  keyColumns: ['id'],
  rules: { columnTypes: { id: 'NUMBER(10)', amount: 'NUMBER(12,2)' } },
};

async function freshStoreWithPair() {
  const store = createStore(await openDb(':memory:'));
  const project = await store.createProject({ name: 'Hook Proj' });
  const tp = await store.createTablePair(project.id, PAIR);
  return { store, project, tp };
}

// Verify an event row's Ed25519 signature the way a recipient would: over
// "<timestamp>.<body>" with the published public key for the stamped keyId.
function verifyEventRow(eventRow, keyInfo) {
  const pub = keyInfo.keys[eventRow.signature_keyid] || keyInfo.publicKey;
  return verifyMessageSignature(`${eventRow.signed_ts}.${eventRow.payload_json}`, eventRow.signature, pub);
}

const isMasked = (v) => !!(v && typeof v === 'object' && v.masked === true);
const exemplarsOf = (f) => [f.expectedValue, f.actualValue, f.key];

// ---------------------------------------------------------------------------
// (A) redaction (pure)
// ---------------------------------------------------------------------------

test('maskExemplar: hashes raw cell data to a non-readable token (null stays null)', () => {
  assert.equal(maskExemplar(null), null);
  assert.equal(maskExemplar(undefined), null);
  const m = maskExemplar('4111111111111111');
  assert.equal(m.masked, true);
  assert.match(m.sha256, /^sha256:[0-9a-f]{64}$/);
  assert.equal(m.length, 16);
  assert.equal(m.sha256.includes('4111'), false, 'the raw value never appears in the token');
  // correlatable: identical inputs => identical token
  assert.equal(maskExemplar('x').sha256, maskExemplar('x').sha256);
});

test('buildRunEventPayload: masks exemplars by default, reveals on opt-in, strips secret-named fields', () => {
  const runRow = {
    id: 'run_1', project_id: 'p', table_pair_id: 'tp', status: 'completed', verdict: 'FAIL',
    source_row_count: 10, matched_rows: 8, mismatched_rows: 2, evidence_hash: 'sha256:abc',
  };
  // diagnosis carries a secret-named key; on reveal it is included verbatim, so
  // redact() must still strip the secret while keeping non-secret fields.
  const findingRows = [{ severity: 'high', type: 'VALUE_MISMATCH', column_name: 'amount', message: 'mismatch', key_json: '42', expected_value: '100.00', actual_value: '999.00', diagnosis_json: '{"password":"hunter2","raw":"100.00"}' }];

  const masked = buildRunEventPayload({ type: 'run.completed', eventId: 'evt_x', workspaceId: 'ws', createdAt: 't', runRow, findingRows, reveal: false });
  assert.equal(masked.revealMode, REVEAL_MASKED);
  assert.equal(masked.run.matchedRows, 8, 'authoritative totals pass through');
  const mf = masked.findings[0];
  assert.ok(isMasked(mf.expectedValue) && isMasked(mf.actualValue) && isMasked(mf.key), 'exemplars masked');
  assert.equal(mf.expectedValue.sha256.includes('100.00'), false);
  assert.equal('diagnosis' in mf, false, 'raw diagnosis omitted while masked');

  const revealed = buildRunEventPayload({ type: 'run.completed', eventId: 'evt_x', workspaceId: 'ws', createdAt: 't', runRow, findingRows, reveal: true });
  assert.equal(revealed.revealMode, REVEAL_REVEALED);
  const rf = revealed.findings[0];
  assert.equal(rf.expectedValue, '100.00', 'raw exemplar revealed on opt-in');
  assert.equal(rf.actualValue, '999.00');
  assert.equal(rf.key, '42');
  assert.equal(rf.diagnosis.raw, '100.00', 'non-secret diagnosis field preserved');
  assert.equal(rf.diagnosis.password, '***REDACTED***', 'secret-named field stripped even when revealing exemplars');
});

// ---------------------------------------------------------------------------
// (B) emit + deliver (store, no server)
// ---------------------------------------------------------------------------

test('a terminal run emits a SIGNED event the recipient can verify (masked by default)', async () => {
  const { store, project, tp } = await freshStoreWithPair();
  await store.createSubscription({ url: 'https://example.test/hook', events: ['*'], enabled: true, maxAttempts: 3 });

  await store.createRun({ projectId: project.id, tablePairId: tp.id });
  const done = await processNextRun(store); // executes + emits
  assert.equal(done.status, 'completed');
  assert.equal(done.verdict, 'FAIL');

  const deliveries = await store.listDeliveries({});
  assert.ok(deliveries.length >= 1, 'at least the run.completed delivery exists');

  const keyInfo = getPublicKeyInfo();
  const seenTypes = new Set();
  for (const d of deliveries) {
    const ev = await store.getOutboundEvent(d.event_id);
    assert.ok(verifyEventRow(ev, keyInfo), `signature verifies for ${ev.type}`);
    assert.equal(ev.reveal_mode, 'masked');
    // tamper check: flipping the body breaks verification
    const tampered = { ...ev, payload_json: ev.payload_json.replace('FAIL', 'PASS') };
    assert.equal(verifyEventRow(tampered, keyInfo), false, 'a modified payload fails verification');
    seenTypes.add(ev.type);
  }
  assert.ok(seenTypes.has(EVENT_TYPES.RUN_COMPLETED), 'run.completed event was emitted on verdict');
});

test('redaction: exemplars masked by default; raw ONLY after the per-workspace opt-in', async () => {
  const { store, project, tp } = await freshStoreWithPair();
  await store.createSubscription({ url: 'https://example.test/hook', events: ['run.completed'], enabled: true, maxAttempts: 3 });

  // default (masked)
  await store.createRun({ projectId: project.id, tablePairId: tp.id });
  await processNextRun(store);
  const ev1 = await store.getOutboundEvent((await store.listDeliveries({}))[0].event_id);
  const p1 = JSON.parse(ev1.payload_json);
  assert.equal(p1.revealMode, REVEAL_MASKED);
  assert.ok(p1.findings.length >= 1);
  for (const f of p1.findings) for (const v of exemplarsOf(f)) assert.ok(v === null || isMasked(v), 'no raw exemplar leaks by default');
  assert.ok(p1.findings.some((f) => exemplarsOf(f).some(isMasked)), 'a masked exemplar is present');

  // opt in, then a NEW run reveals raw (events are immutable, so a fresh run)
  await store.setOutboundRevealExemplars(true, 'owner@x');
  assert.equal((await store.getOutboundSettings()).revealExemplars, true);
  await store.createRun({ projectId: project.id, tablePairId: tp.id });
  await processNextRun(store);
  const revealedDelivery = (await store.listDeliveries({})).find((d) => d.event_id !== ev1.id);
  const ev2 = await store.getOutboundEvent(revealedDelivery.event_id);
  const p2 = JSON.parse(ev2.payload_json);
  assert.equal(p2.revealMode, REVEAL_REVEALED);
  for (const f of p2.findings) for (const v of exemplarsOf(f)) assert.equal(isMasked(v), false, 'revealed payload carries raw values, not masked tokens');
  assert.ok(p2.findings.some((f) => exemplarsOf(f).some((v) => typeof v === 'string' && v.length > 0)), 'a raw exemplar is present after opt-in');
});

test('emission is idempotent: re-emitting the same run creates no duplicate event or delivery', async () => {
  const { store, project, tp } = await freshStoreWithPair();
  await store.createSubscription({ url: 'https://example.test/hook', events: ['*'], enabled: true, maxAttempts: 3 });
  const run = await store.createRun({ projectId: project.id, tablePairId: tp.id });
  const done = await processNextRun(store); // emits once

  const before = (await store.listDeliveries({})).length;
  await emitRunEvents(store.forWorkspace(done.workspace_id), done); // emit again
  await emitRunEvents(store.forWorkspace(done.workspace_id), done); // and again
  const after = (await store.listDeliveries({})).length;
  assert.equal(after, before, 'no duplicate logical deliveries on re-emit');
});

test('retried delivery is idempotent: failure -> backoff -> success updates ONE row, same idempotency key', async () => {
  const { store, project, tp } = await freshStoreWithPair();
  // scope to a single event type so exactly ONE delivery exists
  await store.createSubscription({ url: 'https://example.test/hook', events: ['run.completed'], enabled: true, maxAttempts: 3 });
  await store.createRun({ projectId: project.id, tablePairId: tp.id });
  await processNextRun(store);
  assert.equal((await store.listDeliveries({})).length, 1);

  const calls = [];
  let attempt = 0;
  const deliver = async (req) => { calls.push(req); attempt += 1; return attempt === 1 ? { ok: false, statusCode: 500 } : { ok: true, statusCode: 200 }; };

  const now = new Date().toISOString();
  const r1 = await processDueDeliveries(store, { now, deliver });
  assert.equal(r1.length, 1);
  assert.equal(r1[0].status, 'failed');
  let d = (await store.listDeliveries({}))[0];
  assert.equal(d.status, 'failed');
  assert.equal(d.attempts, 1);
  assert.ok(d.next_attempt_at > now, 'a backoff was scheduled');

  // not due yet at the same instant -> no second attempt, no new row
  assert.equal((await processDueDeliveries(store, { now, deliver })).length, 0);
  assert.equal((await store.listDeliveries({})).length, 1);

  // past the backoff -> delivered; still ONE row, attempts incremented
  const later = new Date(Date.parse(now) + 2 * 60 * 60 * 1000).toISOString();
  const r2 = await processDueDeliveries(store, { now: later, deliver });
  assert.equal(r2[0].status, 'delivered');
  d = (await store.listDeliveries({}))[0];
  assert.equal(d.status, 'delivered');
  assert.equal(d.attempts, 2);
  assert.equal((await store.listDeliveries({})).length, 1, 'no duplicate delivery row across the retry');
  // the recipient saw the SAME idempotency key on both attempts (so it can dedupe)
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers['X-MAP-Idempotency-Key'], calls[1].headers['X-MAP-Idempotency-Key']);
});

test('delivery exhausts after max_attempts and is audited', async () => {
  const { store, project, tp } = await freshStoreWithPair();
  await store.createSubscription({ url: 'https://example.test/hook', events: ['run.completed'], enabled: true, maxAttempts: 2 });
  await store.createRun({ projectId: project.id, tablePairId: tp.id });
  await processNextRun(store);

  const fail = async () => ({ ok: false, statusCode: 503 });
  let now = Date.now();
  await processDueDeliveries(store, { now: new Date(now).toISOString(), deliver: fail }); // attempt 1 -> failed
  now += 2 * 60 * 60 * 1000;
  const last = await processDueDeliveries(store, { now: new Date(now).toISOString(), deliver: fail }); // attempt 2 -> exhausted
  assert.equal(last[0].status, 'exhausted');
  const d = (await store.listDeliveries({}))[0];
  assert.equal(d.status, 'exhausted');
  assert.equal(d.attempts, 2);
  const audit = await store.listAuditEntries({ action: 'webhook.failed' });
  assert.ok(audit.some((e) => JSON.parse(e.metadata_json).exhausted === true), 'exhaustion is audited');
});

// ---------------------------------------------------------------------------
// (C) HTTP with auth ON
// ---------------------------------------------------------------------------

test('subscriptions + reveal opt-in (HTTP): RBAC-gated to owner/admin, read open, audited', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call } = app;

    // owner creates a subscription
    const created = await call('/api/webhooks/subscriptions', {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { url: 'https://example.test/hook', events: ['run.completed', 'finding.critical'] },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.enabled, true);
    assert.deepEqual(created.body.events, ['run.completed', 'finding.critical']);
    const subId = created.body.id;

    // engineer and viewer may NOT manage (subscription:manage is owner/admin)
    const engineerTok = await addMember(app, ctx, 'eng-hook', 'engineer');
    const viewerTok = await addMember(app, ctx, 'view-hook', 'viewer');
    assert.equal((await call('/api/webhooks/subscriptions', { method: 'POST', token: engineerTok, ws: ctx.ws.id, body: { url: 'https://e.test/h' } })).status, 403);
    assert.equal((await call('/api/webhooks/subscriptions', { method: 'POST', token: viewerTok, ws: ctx.ws.id, body: { url: 'https://v.test/h' } })).status, 403);

    // admin MAY manage
    const adminTok = await addMember(app, ctx, 'admin-hook', 'admin');
    assert.equal((await call('/api/webhooks/subscriptions', { method: 'POST', token: adminTok, ws: ctx.ws.id, body: { url: 'https://a.test/h' } })).status, 201);

    // read is open to a viewer (subscription:read)
    assert.equal((await call('/api/webhooks/subscriptions', { token: viewerTok, ws: ctx.ws.id })).status, 200);

    // bad input -> 400
    assert.equal((await call('/api/webhooks/subscriptions', { method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { url: 'ftp://nope' } })).status, 400);
    assert.equal((await call('/api/webhooks/subscriptions', { method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id, body: { url: 'https://x.test', events: ['bogus'] } })).status, 400);

    // reveal opt-in: default false; engineer 403; owner toggles; audited
    assert.equal((await call('/api/outbound/settings', { token: ctx.ownerToken, ws: ctx.ws.id })).body.revealExemplars, false);
    assert.equal((await call('/api/outbound/settings', { method: 'PUT', token: engineerTok, ws: ctx.ws.id, body: { revealExemplars: true } })).status, 403);
    const put = await call('/api/outbound/settings', { method: 'PUT', token: ctx.ownerToken, ws: ctx.ws.id, body: { revealExemplars: true } });
    assert.equal(put.status, 200);
    assert.equal(put.body.revealExemplars, true);

    // delete (owner)
    assert.equal((await call(`/api/webhooks/subscriptions/${subId}`, { method: 'DELETE', token: ctx.ownerToken, ws: ctx.ws.id })).status, 204);

    const entries = (await ctx.base.forWorkspace(ctx.ws.id).listAuditEntries({ order: 'asc' })).map((e) => e.action);
    assert.ok(entries.includes('subscription.created'));
    assert.ok(entries.includes('subscription.deleted'));
    assert.ok(entries.includes('outbound.reveal_changed'));
  } finally { app.srv.close(); }
});

test('end-to-end (HTTP + worker): a run emits a signed, masked webhook the recipient verifies + logs', async () => {
  const app = await freshAuthApp();
  try {
    const ctx = await provision(app);
    const { call } = app;

    const created = await call('/api/webhooks/subscriptions', {
      method: 'POST', token: ctx.ownerToken, ws: ctx.ws.id,
      body: { url: 'https://example.test/hook', events: ['run.completed'] },
    });
    const subId = created.body.id;

    // a completed run (worker path) emits the event + a pending delivery
    await completedRun(app, ctx, ctx.ownerToken);

    // drain deliveries with a CAPTURING recipient
    const calls = [];
    const deliver = async (req) => { calls.push(req); return { ok: true, statusCode: 200 }; };
    const sent = await processDueDeliveries(ctx.base, { now: new Date().toISOString(), deliver });
    assert.ok(sent.some((s) => s.status === 'delivered'));
    assert.equal(calls.length, 1);

    // the recipient verifies the signature over "<timestamp>.<body>"
    const { headers, body } = calls[0];
    const keyInfo = getPublicKeyInfo();
    const pub = keyInfo.keys[headers['X-MAP-Signature-KeyId']] || keyInfo.publicKey;
    assert.ok(verifyMessageSignature(`${headers['X-MAP-Timestamp']}.${body}`, headers['X-MAP-Signature'], pub), 'recipient verifies the webhook signature');

    // masked by default
    const payload = JSON.parse(body);
    assert.equal(payload.type, 'run.completed');
    assert.equal(payload.revealMode, REVEAL_MASKED);
    assert.equal(payload.run.verdict, 'FAIL');

    // and it is recorded in the append-only delivery log
    const log = await call(`/api/webhooks/subscriptions/${subId}/deliveries`, { token: ctx.ownerToken, ws: ctx.ws.id });
    assert.equal(log.status, 200);
    assert.equal(log.body.deliveries[0].status, 'delivered');
    assert.equal(log.body.deliveries[0].idempotencyKey, headers['X-MAP-Idempotency-Key']);
  } finally { app.srv.close(); }
});

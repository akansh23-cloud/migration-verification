// events.js (module)
// The outbound EVENT BUS. Two halves, both off the deterministic engine path:
//
//   emitRunEvents(store, runRow)  — when a run reaches a terminal state, build
//     the signed, redacted event ONCE per (run, type) and fan it out to matching
//     enabled subscriptions as logical deliveries. Idempotent by construction:
//     event ids are DETERMINISTIC (evt_<sha256(runId:type)>) and delivery
//     idempotency keys are UNIQUE, so re-emitting the same run never duplicates
//     an event or a delivery. Best-effort: the worker wraps the call in try/catch
//     so emission can never disturb run completion.
//
//   processDueDeliveries(store, opts) — claim DUE deliveries (pending, or failed
//     and past their backoff) and POST them, with retries + a terminal
//     'exhausted' state. Each terminal outcome is recorded in the immutable audit
//     chain. The HTTP POST is injectable (`deliver`) so tests drive a recipient.
//
// Signatures reuse the F2 evidence-signing keyset: the body is signed as
// "<timestamp>.<payload>" with Ed25519, and a recipient verifies it against the
// published public key (GET /api/signing-key) for the stamped keyId. Redaction
// (outbound.js) masks raw exemplars unless the workspace opted in. No count,
// hash, verdict, or evidence object is ever set or modified here.

import crypto from 'node:crypto';
import { buildRunEventPayload } from './outbound.js';
import { signMessage } from './signing.js';
import { AUDIT_ACTIONS } from './audit.js';

export const EVENT_TYPES = Object.freeze({
  RUN_COMPLETED: 'run.completed',
  RUN_FAILED: 'run.failed',
  FINDING_CRITICAL: 'finding.critical',
});
export const ALL_EVENT_TYPES = Object.freeze(Object.values(EVENT_TYPES));

// Default retry backoff: exponential from 1 min, capped at 1 hour.
const BACKOFF_BASE_MS = 60 * 1000;
const BACKOFF_CAP_MS = 60 * 60 * 1000;
const defaultBackoffMs = (attempt) => Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1), BACKOFF_CAP_MS);

const SYSTEM_ACTOR = { actorType: 'system', actorId: null, actorSubject: 'webhook' };

function deterministicEventId(runId, type) {
  return 'evt_' + crypto.createHash('sha256').update(`${runId}:${type}`, 'utf8').digest('hex').slice(0, 32);
}

function eventTypesForRun(runRow, findingRows) {
  if (runRow.status === 'completed') {
    const types = [EVENT_TYPES.RUN_COMPLETED];
    if (findingRows.some((f) => String(f.severity).toLowerCase() === 'high')) types.push(EVENT_TYPES.FINDING_CRITICAL);
    return types;
  }
  if (runRow.status === 'failed') return [EVENT_TYPES.RUN_FAILED];
  return [];
}

function subscriptionWants(sub, type) {
  let events = [];
  try { events = JSON.parse(sub.events_json) || []; } catch { events = []; }
  return events.includes('*') || events.includes(type);
}

/**
 * Emit outbound events for a terminal run. `store` must be scoped to the run's
 * workspace. Returns a summary of events created (empty when there are no
 * matching enabled subscriptions). Idempotent — safe to call more than once for
 * the same run (e.g. after a stale-run re-execution).
 */
export async function emitRunEvents(store, runRow) {
  if (!runRow || (runRow.status !== 'completed' && runRow.status !== 'failed')) return [];
  const subs = (await store.listSubscriptions()).filter((s) => s.enabled);
  if (!subs.length) return [];
  const findingRows = await store.listFindings(runRow.id);
  const reveal = await store.getOutboundRevealExemplars();

  const created = [];
  for (const type of eventTypesForRun(runRow, findingRows)) {
    const matching = subs.filter((s) => subscriptionWants(s, type));
    if (!matching.length) continue;

    const eventId = deterministicEventId(runRow.id, type);
    let event = await store.getOutboundEvent(eventId);
    if (!event) {
      const createdAt = new Date().toISOString();
      const signedTs = String(Date.now());
      const payloadObj = buildRunEventPayload({
        type, eventId, workspaceId: store.workspaceId, createdAt, runRow, findingRows, reveal,
      });
      const payloadJson = JSON.stringify(payloadObj);
      const sig = signMessage(`${signedTs}.${payloadJson}`);
      event = await store.createOutboundEvent({
        id: eventId, type, runId: runRow.id, tablePairId: runRow.table_pair_id, verdict: runRow.verdict ?? null,
        revealMode: reveal ? 'revealed' : 'masked',
        payloadJson,
        payloadHash: 'sha256:' + crypto.createHash('sha256').update(payloadJson, 'utf8').digest('hex'),
        signature: sig.signature, signatureKeyId: sig.keyId, signatureAlg: sig.alg, signedTs,
      });
    }
    for (const sub of matching) {
      await store.createWebhookDelivery({
        eventId, subscriptionId: sub.id, idempotencyKey: `${eventId}:${sub.id}`, maxAttempts: sub.max_attempts,
      });
    }
    created.push({ eventId, type, deliveries: matching.length });
  }
  return created;
}

// Build the HTTP headers a delivery carries. The signature + timestamp + keyId
// let the recipient verify authenticity; the idempotency key lets it dedupe.
function deliveryHeaders(event, delivery) {
  return {
    'Content-Type': 'application/json',
    'X-MAP-Event': event.type,
    'X-MAP-Delivery-Id': delivery.id,
    'X-MAP-Idempotency-Key': delivery.idempotency_key,
    'X-MAP-Timestamp': event.signed_ts,
    'X-MAP-Signature': event.signature,
    'X-MAP-Signature-KeyId': event.signature_keyid,
    'X-MAP-Signature-Alg': event.signature_alg,
  };
}

// The default deliverer: POST the signed body with a hard timeout. Returns
// { ok, statusCode }; a network error throws (handled by processDueDeliveries).
export async function fetchDeliver({ url, body, headers, timeoutMs = 10000 }) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'POST', headers, body, signal: ctrl.signal });
    return { ok: res.status >= 200 && res.status < 300, statusCode: res.status };
  } finally {
    clearTimeout(t);
  }
}

/**
 * Attempt every DUE delivery once. `store` is the base (workspace-agnostic)
 * store. Each claim is atomic + advances attempts, so the same delivery is never
 * sent twice concurrently; on failure the delivery is rescheduled with backoff
 * until max_attempts, then marked 'exhausted'. Terminal outcomes are audited.
 * @param {object} store
 * @param {object} [opts]
 * @param {string} [opts.now]       ISO instant to evaluate "due" against
 * @param {Function} [opts.deliver] injectable POST fn (default fetchDeliver)
 * @param {number} [opts.max]       cap on deliveries attempted per pass
 * @param {Function} [opts.backoff] (attempt) => ms before the next retry
 * @returns {Promise<Array>} per-delivery outcomes
 */
export async function processDueDeliveries(store, { now = new Date().toISOString(), deliver = fetchDeliver, max = 100, backoff = defaultBackoffMs } = {}) {
  const results = [];
  for (let i = 0; i < max; i++) {
    const d = await store.claimDueDelivery(now); // pending|failed(due) -> delivering, attempts++
    if (!d) break;
    const scoped = store.forWorkspace(d.workspace_id);
    const event = await scoped.getOutboundEvent(d.event_id);
    const sub = await scoped.getSubscription(d.subscription_id);

    // Undeliverable (subscription gone/disabled, or event missing): terminal.
    if (!event || !sub || !sub.enabled) {
      const reason = !sub ? 'subscription removed' : (!sub.enabled ? 'subscription disabled' : 'event missing');
      await scoped.markDeliveryExhausted(d.id, { error: reason });
      await scoped.appendAuditEntry({
        ...SYSTEM_ACTOR, action: AUDIT_ACTIONS.WEBHOOK_FAILED,
        targetType: 'webhook_delivery', targetId: d.id,
        metadata: { eventId: d.event_id, subscriptionId: d.subscription_id, reason, exhausted: true },
      });
      results.push({ deliveryId: d.id, status: 'exhausted', reason });
      continue;
    }

    let ok = false; let statusCode = null; let errMsg = null;
    try {
      const res = await deliver({ url: sub.url, body: event.payload_json, headers: deliveryHeaders(event, d) });
      statusCode = res?.statusCode ?? null;
      ok = !!res?.ok;
    } catch (e) {
      errMsg = e?.message || String(e);
    }

    if (ok) {
      await scoped.markDeliveryDelivered(d.id, statusCode);
      await scoped.appendAuditEntry({
        ...SYSTEM_ACTOR, action: AUDIT_ACTIONS.WEBHOOK_DELIVERED,
        targetType: 'webhook_delivery', targetId: d.id,
        metadata: { eventId: d.event_id, subscriptionId: d.subscription_id, statusCode, attempts: d.attempts },
      });
      results.push({ deliveryId: d.id, status: 'delivered', statusCode });
    } else if (d.attempts >= d.max_attempts) {
      await scoped.markDeliveryExhausted(d.id, { statusCode, error: errMsg });
      await scoped.appendAuditEntry({
        ...SYSTEM_ACTOR, action: AUDIT_ACTIONS.WEBHOOK_FAILED,
        targetType: 'webhook_delivery', targetId: d.id,
        metadata: { eventId: d.event_id, subscriptionId: d.subscription_id, statusCode, error: errMsg, attempts: d.attempts, exhausted: true },
      });
      results.push({ deliveryId: d.id, status: 'exhausted', statusCode, error: errMsg });
    } else {
      const nextAttemptAt = new Date(Date.parse(now) + backoff(d.attempts)).toISOString();
      await scoped.markDeliveryRetry(d.id, { statusCode, error: errMsg, nextAttemptAt });
      results.push({ deliveryId: d.id, status: 'failed', statusCode, error: errMsg, nextAttemptAt });
    }
  }
  return results;
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

/**
 * Run delivery as its OWN loop until `signal` aborts. The primitive for a
 * DEDICATED delivery process. The bundled `npm run worker` process instead
 * drains deliveries on its own loop (worker.js), so a claim never overlaps a run
 * claim on a single SQLite connection.
 */
export async function runDeliveryWorker(store, { intervalMs = 5 * 1000, signal, deliver, onDelivered } = {}) {
  while (!signal?.aborted) {
    try {
      const results = await processDueDeliveries(store, { now: new Date().toISOString(), deliver });
      if (results.length) onDelivered?.(results);
    } catch (e) {
      console.error('[delivery] tick error:', e?.message || e);
    }
    if (signal?.aborted) break;
    await sleep(intervalMs, signal);
  }
}

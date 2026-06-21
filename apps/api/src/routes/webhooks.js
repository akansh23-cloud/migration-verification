// routes/webhooks.js
// The outbound event bus' control surface:
//   * /api/outbound/settings    — the per-workspace reveal-exemplars opt-in
//                                 (read: subscription:read; change: subscription:manage, audited)
//   * /api/webhooks/subscriptions — webhook subscription CRUD
//                                 (read: subscription:read; manage: subscription:manage, audited)
//   * /api/webhooks/.../deliveries + /events/:id — the append-only delivery log
//                                 and the signed events that were emitted (read-only)
//
// Subscriptions and settings are workspace-scoped via req.store. The reveal
// opt-in governs raw cell data leaving the platform, so it is owner/admin-only
// and every change is on the immutable audit chain.

import { Router } from 'express';
import { publicSubscription, publicDelivery, publicOutboundEvent } from '../store.js';
import { ALL_EVENT_TYPES } from '../events.js';
import { asyncHandler, httpError } from './_helpers.js';
import { actorFromReq, AUDIT_ACTIONS } from '../audit.js';

const VALID_EVENTS = new Set([...ALL_EVENT_TYPES, '*']);

function validateUrl(url) {
  if (typeof url !== 'string' || !url.trim()) throw httpError(400, 'A subscription "url" is required.');
  let parsed;
  try { parsed = new URL(url); } catch { throw httpError(400, `"url" is not a valid URL: ${url}`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw httpError(400, '"url" must be an http(s) endpoint.');
  }
  return url;
}

function validateEvents(events) {
  if (events === undefined) return ['*'];
  if (!Array.isArray(events) || events.length === 0) throw httpError(400, '"events" must be a non-empty array of event types (or ["*"]).');
  for (const e of events) {
    if (!VALID_EVENTS.has(e)) throw httpError(400, `Unknown event type "${e}"`, { supported: [...VALID_EVENTS] });
  }
  return events;
}

function validateMaxAttempts(maxAttempts) {
  if (maxAttempts === undefined) return 5;
  const n = Number(maxAttempts);
  if (!Number.isInteger(n) || n < 1 || n > 10) throw httpError(400, '"maxAttempts" must be an integer between 1 and 10.');
  return n;
}

export function webhooksRouter({ guard } = {}) {
  const router = Router();
  const allow = guard || (() => (req, res, next) => next());

  // ---- outbound reveal policy (platform-wide opt-in) ----
  router.get('/outbound/settings', allow('subscription:read'), asyncHandler(async (req, res) => {
    res.json(await req.store.getOutboundSettings());
  }));

  router.put('/outbound/settings', allow('subscription:manage'), asyncHandler(async (req, res) => {
    if (typeof req.body?.revealExemplars !== 'boolean') {
      throw httpError(400, '"revealExemplars" (boolean) is required.');
    }
    const reveal = req.body.revealExemplars;
    const updated = await req.store.setOutboundRevealExemplars(reveal, actorFromReq(req).actorSubject || null);
    await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.OUTBOUND_REVEAL_CHANGED,
      targetType: 'workspace', targetId: req.store.workspaceId,
      metadata: { revealExemplars: reveal },
    });
    res.json(updated);
  }));

  // ---- webhook subscriptions ----
  router.post('/webhooks/subscriptions', allow('subscription:manage'), asyncHandler(async (req, res) => {
    const url = validateUrl(req.body?.url);
    const events = validateEvents(req.body?.events);
    const maxAttempts = validateMaxAttempts(req.body?.maxAttempts);
    const enabled = req.body?.enabled !== false;
    const sub = await req.store.createSubscription({ url, events, enabled, maxAttempts, createdBy: actorFromReq(req).actorSubject || null });
    await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.SUBSCRIPTION_CREATED,
      targetType: 'webhook_subscription', targetId: sub.id,
      metadata: { url, events, enabled, maxAttempts },
    });
    res.status(201).json(publicSubscription(sub));
  }));

  router.get('/webhooks/subscriptions', allow('subscription:read'), asyncHandler(async (req, res) => {
    res.json((await req.store.listSubscriptions()).map(publicSubscription));
  }));

  router.get('/webhooks/subscriptions/:id', allow('subscription:read'), asyncHandler(async (req, res) => {
    const sub = await req.store.getSubscription(req.params.id);
    if (!sub) throw httpError(404, `Subscription not found: ${req.params.id}`);
    res.json(publicSubscription(sub));
  }));

  router.patch('/webhooks/subscriptions/:id', allow('subscription:manage'), asyncHandler(async (req, res) => {
    const existing = await req.store.getSubscription(req.params.id);
    if (!existing) throw httpError(404, `Subscription not found: ${req.params.id}`);
    const fields = {};
    if (req.body?.url !== undefined) fields.url = validateUrl(req.body.url);
    if (req.body?.events !== undefined) fields.events = validateEvents(req.body.events);
    if (req.body?.maxAttempts !== undefined) fields.maxAttempts = validateMaxAttempts(req.body.maxAttempts);
    if (typeof req.body?.enabled === 'boolean') fields.enabled = req.body.enabled;
    if (Object.keys(fields).length === 0) throw httpError(400, 'No updatable fields supplied (url, events, enabled, maxAttempts).');
    const updated = await req.store.updateSubscription(existing.id, fields);
    await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.SUBSCRIPTION_UPDATED,
      targetType: 'webhook_subscription', targetId: existing.id,
      metadata: { changed: Object.keys(fields) },
    });
    res.json(publicSubscription(updated));
  }));

  router.delete('/webhooks/subscriptions/:id', allow('subscription:manage'), asyncHandler(async (req, res) => {
    const removed = await req.store.deleteSubscription(req.params.id);
    if (!removed) throw httpError(404, `Subscription not found: ${req.params.id}`);
    await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.SUBSCRIPTION_DELETED,
      targetType: 'webhook_subscription', targetId: removed.id,
      metadata: { url: removed.url },
    });
    res.status(204).end();
  }));

  // ---- the append-only delivery log + emitted events (read-only) ----
  router.get('/webhooks/subscriptions/:id/deliveries', allow('subscription:read'), asyncHandler(async (req, res) => {
    const sub = await req.store.getSubscription(req.params.id);
    if (!sub) throw httpError(404, `Subscription not found: ${req.params.id}`);
    const limit = Math.max(1, Math.min(Number(req.query.limit ?? 50) || 50, 200));
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    const rows = await req.store.listDeliveries({ subscriptionId: sub.id, limit, offset });
    res.json({ subscriptionId: sub.id, limit, offset, deliveries: rows.map(publicDelivery) });
  }));

  router.get('/webhooks/deliveries', allow('subscription:read'), asyncHandler(async (req, res) => {
    const limit = Math.max(1, Math.min(Number(req.query.limit ?? 50) || 50, 200));
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    const rows = await req.store.listDeliveries({
      subscriptionId: req.query.subscriptionId || null,
      eventId: req.query.eventId || null,
      limit, offset,
    });
    res.json({ limit, offset, deliveries: rows.map(publicDelivery) });
  }));

  router.get('/webhooks/events/:id', allow('subscription:read'), asyncHandler(async (req, res) => {
    const event = await req.store.getOutboundEvent(req.params.id);
    if (!event) throw httpError(404, `Event not found: ${req.params.id}`);
    res.json(publicOutboundEvent(event));
  }));

  return router;
}

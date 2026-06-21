// routes/schedules.js
// The scheduling + run-history foundation. Two surfaces, both read STORED state
// and never touch the deterministic engine:
//
//   * run schedules (workspace-scoped, per table pair). A schedule enqueues a
//     run for its table pair on a cadence (cron or interval). The scheduler
//     ticker (scheduler.js) only ENQUEUES onto the existing worker queue — a
//     scheduled run is a normal 'pending' run the deterministic worker executes,
//     producing an identical evidence bundle. Create / update / enable / disable
//     are RBAC-gated (schedule:manage) and audited.
//
//   * per-table-pair run history: a paginated, newest-first list of a pair's
//     runs carrying the STORED authoritative totals (verdict, counts, evidence
//     hash, timestamps) exactly as persisted. It NEVER recomputes a number.
//
// RBAC: read schedules + history = schedule:read / run:read; manage schedules =
// schedule:manage (owner/admin/engineer).

import { Router } from 'express';
import { publicSchedule, publicRun } from '../store.js';
import { ENGINES } from '@map/shared';
import { asyncHandler, httpError } from './_helpers.js';
import { actorFromReq, AUDIT_ACTIONS } from '../audit.js';
import { normalizeScheduleSpec, computeNextRunAt } from '../schedule.js';

const ENGINE_IDS = new Set(ENGINES.map((e) => e.id));

// Validate an optional engine override exactly as the run trigger does.
function validateEngine(engine) {
  if (engine != null && !ENGINE_IDS.has(String(engine))) {
    throw httpError(400, `Unknown engine "${engine}"`, { supported: [...ENGINE_IDS] });
  }
  return engine != null ? String(engine) : null;
}

// Parse an optional ISO timestamp from the body (first-fire override / reschedule).
function parseNextRunAt(value) {
  if (value === null) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw httpError(400, '"nextRunAt" must be an ISO-8601 timestamp (or null).');
  return d.toISOString();
}

export function schedulesRouter({ guard } = {}) {
  const router = Router();
  const allow = guard || (() => (req, res, next) => next());

  // POST /api/table-pairs/:tablePairId/schedules
  // body: { kind:'cron'|'interval', cron?, intervalMs?, engine?, enabled?, nextRunAt? }
  router.post('/table-pairs/:tablePairId/schedules', allow('schedule:manage'), asyncHandler(async (req, res) => {
    const tp = await req.store.getTablePair(req.params.tablePairId);
    if (!tp) throw httpError(404, `Table pair not found: ${req.params.tablePairId}`);

    let spec;
    try {
      spec = normalizeScheduleSpec({ kind: req.body?.kind, cron: req.body?.cron, intervalMs: req.body?.intervalMs });
    } catch (e) {
      throw httpError(400, e.message, e.code ? { code: e.code } : undefined);
    }
    const engine = validateEngine(req.body?.engine);
    const enabled = req.body?.enabled !== false; // default true
    const now = new Date().toISOString();
    // First fire: an explicit nextRunAt (precise scheduling / "fire at T") or the
    // next occurrence computed from the spec.
    const nextRunAt = req.body?.nextRunAt !== undefined
      ? parseNextRunAt(req.body.nextRunAt)
      : computeNextRunAt(spec, now);

    const sch = await req.store.createSchedule({
      projectId: tp.project_id,
      tablePairId: tp.id,
      kind: spec.kind,
      cronExpr: spec.cronExpr,
      intervalMs: spec.intervalMs,
      engine,
      enabled,
      nextRunAt,
    });
    await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.SCHEDULE_CREATED,
      targetType: 'schedule', targetId: sch.id,
      metadata: { tablePairId: tp.id, kind: spec.kind, cron: spec.cronExpr, intervalMs: spec.intervalMs, engine, enabled },
    });
    res.status(201).json(publicSchedule(sch));
  }));

  // GET /api/table-pairs/:tablePairId/schedules
  router.get('/table-pairs/:tablePairId/schedules', allow('schedule:read'), asyncHandler(async (req, res) => {
    const tp = await req.store.getTablePair(req.params.tablePairId);
    if (!tp) throw httpError(404, `Table pair not found: ${req.params.tablePairId}`);
    res.json((await req.store.listSchedules(tp.id)).map(publicSchedule));
  }));

  // GET /api/schedules/:id
  router.get('/schedules/:id', allow('schedule:read'), asyncHandler(async (req, res) => {
    const sch = await req.store.getSchedule(req.params.id);
    if (!sch) throw httpError(404, `Schedule not found: ${req.params.id}`);
    res.json(publicSchedule(sch));
  }));

  // PATCH /api/schedules/:id
  // body may set: enabled, kind, cron, intervalMs, engine, nextRunAt.
  // Changing the cadence (or re-enabling) rolls next_run_at forward from now so a
  // long-disabled schedule does not backfill a burst of missed runs.
  router.patch('/schedules/:id', allow('schedule:manage'), asyncHandler(async (req, res) => {
    const existing = await req.store.getSchedule(req.params.id);
    if (!existing) throw httpError(404, `Schedule not found: ${req.params.id}`);

    const fields = {};
    let auditAction = AUDIT_ACTIONS.SCHEDULE_UPDATED;
    const now = new Date().toISOString();

    // enable / disable
    if (typeof req.body?.enabled === 'boolean') {
      fields.enabled = req.body.enabled;
      auditAction = req.body.enabled ? AUDIT_ACTIONS.SCHEDULE_ENABLED : AUDIT_ACTIONS.SCHEDULE_DISABLED;
      if (req.body.enabled) {
        // Roll the next fire forward from now on (re-)enable.
        fields.nextRunAt = computeNextRunAt(
          { kind: existing.kind, cronExpr: existing.cron_expr, intervalMs: existing.interval_ms },
          now
        );
      }
    }

    // cadence change (kind / cron / interval) — recompute next_run_at from spec
    if (req.body?.kind !== undefined || req.body?.cron !== undefined || req.body?.intervalMs !== undefined) {
      let spec;
      try {
        spec = normalizeScheduleSpec({
          kind: req.body?.kind ?? existing.kind,
          cron: req.body?.cron ?? existing.cron_expr,
          intervalMs: req.body?.intervalMs ?? existing.interval_ms,
        });
      } catch (e) {
        throw httpError(400, e.message, e.code ? { code: e.code } : undefined);
      }
      fields.kind = spec.kind;
      fields.cronExpr = spec.cronExpr;
      fields.intervalMs = spec.intervalMs;
      fields.nextRunAt = computeNextRunAt(spec, now);
    }

    if (req.body?.engine !== undefined) fields.engine = validateEngine(req.body.engine);

    // explicit nextRunAt wins over any computed value above (precise reschedule)
    if (req.body?.nextRunAt !== undefined) fields.nextRunAt = parseNextRunAt(req.body.nextRunAt);

    if (Object.keys(fields).length === 0) {
      throw httpError(400, 'No updatable fields supplied (enabled, kind, cron, intervalMs, engine, nextRunAt).');
    }

    const updated = await req.store.updateSchedule(existing.id, fields);
    await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: auditAction,
      targetType: 'schedule', targetId: existing.id,
      metadata: { changed: Object.keys(fields).filter((k) => k !== 'nextRunAt' || req.body?.nextRunAt !== undefined) },
    });
    res.json(publicSchedule(updated));
  }));

  // GET /api/table-pairs/:tablePairId/runs  — paginated run history (newest-first)
  // Returns STORED authoritative totals only (never recomputed). Query: limit
  // (1-200, default 20), offset (>=0, default 0).
  router.get('/table-pairs/:tablePairId/runs', allow('run:read'), asyncHandler(async (req, res) => {
    const tp = await req.store.getTablePair(req.params.tablePairId);
    if (!tp) throw httpError(404, `Table pair not found: ${req.params.tablePairId}`);
    const limit = Math.max(1, Math.min(Number(req.query.limit ?? 20) || 20, 200));
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    const [rows, total] = await Promise.all([
      req.store.listRunHistory(tp.id, { limit, offset }),
      req.store.countRunsByTablePair(tp.id),
    ]);
    res.json({ tablePairId: tp.id, total, limit, offset, runs: rows.map(publicRun) });
  }));

  return router;
}

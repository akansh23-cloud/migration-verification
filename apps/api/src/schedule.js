// schedule.js
// Pure scheduling helpers: validate a schedule spec and compute the next fire
// time. NO side effects and NO engine contact — scheduling is metadata only and
// never reads or writes a count, hash, verdict, or evidence object. Times are
// ISO-8601 UTC strings end to end (the store stamps nowIso() = toISOString()),
// so cron fields are evaluated in UTC, which makes "next fire" deterministic and
// timezone-independent across SQLite and Postgres.
//
// Two kinds:
//   interval — fire every intervalMs (>= MIN_INTERVAL_MS). next = from + intervalMs.
//   cron     — standard 5-field cron (minute hour day-of-month month day-of-week),
//              evaluated in UTC. Supports '*', lists 'a,b', ranges 'a-b', and
//              steps '*/n' / 'a-b/n'. day-of-week 0 or 7 = Sunday. When BOTH
//              day-of-month and day-of-week are restricted, a match on EITHER
//              fires (the conventional cron rule).
//
// This module is dependency-free on purpose: the platform avoids native builds
// and keeps the schedule evaluator small, portable, and fully unit-testable.

export const SCHEDULE_KINDS = Object.freeze(['cron', 'interval']);

// Floor on interval cadence so a misconfigured schedule cannot become a hot
// enqueue loop. One minute (cron's own resolution).
export const MIN_INTERVAL_MS = 60 * 1000;

// Bounded search horizon for the next cron match (in minutes): 366 days. A cron
// that matches nothing in a leap year is treated as never-firing (returns null).
const CRON_HORIZON_MINUTES = 366 * 24 * 60;

export function isScheduleKind(k) {
  return SCHEDULE_KINDS.includes(k);
}

function bad(message, code) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * Validate + normalise a schedule spec from caller input.
 * @param {object} spec  { kind:'cron'|'interval', cron?:string, intervalMs?:number }
 *   (also accepts the row-shaped aliases cronExpr / interval_ms / cron_expr)
 * @returns {{ kind:'cron'|'interval', cronExpr:(string|null), intervalMs:(number|null) }}
 * @throws {Error} with .code ('BAD_KIND'|'BAD_CRON'|'BAD_INTERVAL') on bad input.
 */
export function normalizeScheduleSpec({ kind, cron = null, cronExpr = null, intervalMs = null, interval_ms = null, cron_expr = null } = {}) {
  const k = String(kind || '').toLowerCase();
  if (!isScheduleKind(k)) throw bad(`schedule "kind" must be one of: ${SCHEDULE_KINDS.join(', ')}`, 'BAD_KIND');

  if (k === 'cron') {
    const expr = String(cron ?? cronExpr ?? cron_expr ?? '').trim();
    if (!expr) throw bad('a cron schedule requires a "cron" expression (5 fields)', 'BAD_CRON');
    parseCron(expr); // throws (BAD_CRON) on malformed
    return { kind: 'cron', cronExpr: expr, intervalMs: null };
  }

  const ms = Number(intervalMs ?? interval_ms);
  if (!Number.isFinite(ms) || ms < MIN_INTERVAL_MS) {
    throw bad(`an interval schedule requires "intervalMs" >= ${MIN_INTERVAL_MS}`, 'BAD_INTERVAL');
  }
  return { kind: 'interval', cronExpr: null, intervalMs: Math.floor(ms) };
}

/**
 * The next fire time strictly AFTER `fromIso`.
 *   interval — from + intervalMs.
 *   cron     — the next matching minute (UTC).
 * Accepts either a normalised spec or a raw store row (snake_case columns).
 * @returns {string|null} ISO-8601 UTC timestamp, or null if a cron never matches
 *   within the bounded horizon (treated as never-firing).
 */
export function computeNextRunAt(spec, fromIso = new Date().toISOString()) {
  const from = new Date(fromIso);
  if (Number.isNaN(from.getTime())) throw bad('computeNextRunAt: "fromIso" is not a valid date', 'BAD_FROM');
  const kind = String(spec.kind || '').toLowerCase();

  if (kind === 'interval') {
    const ms = Number(spec.intervalMs ?? spec.interval_ms);
    if (!Number.isFinite(ms) || ms <= 0) throw bad('computeNextRunAt: interval spec missing a positive intervalMs', 'BAD_INTERVAL');
    return new Date(from.getTime() + ms).toISOString();
  }
  if (kind === 'cron') {
    const expr = spec.cronExpr ?? spec.cron_expr ?? spec.cron;
    return nextCronMatch(parseCron(expr), from);
  }
  throw bad(`computeNextRunAt: unknown schedule kind "${spec.kind}"`, 'BAD_KIND');
}

// ---------------------------------------------------------------------------
// cron parsing + matching (UTC, dependency-free)
// ---------------------------------------------------------------------------

// Parse one cron field into a Set of integers within [min,max]. Supports
// '*', 'a', 'a,b', 'a-b', '*/n', and 'a-b/n'.
function parseField(spec, min, max, label) {
  const set = new Set();
  for (const partRaw of String(spec).split(',')) {
    const part = partRaw.trim();
    if (part === '') throw bad(`cron ${label} field has an empty term`, 'BAD_CRON');
    const [rangeStr, stepStr] = part.split('/');
    const step = stepStr === undefined ? 1 : Number(stepStr);
    if (!Number.isInteger(step) || step < 1) throw bad(`cron ${label} step must be a positive integer`, 'BAD_CRON');
    let lo;
    let hi;
    if (rangeStr === '*') {
      lo = min; hi = max;
    } else {
      const ends = rangeStr.split('-');
      if (ends.length > 2) throw bad(`cron ${label} range is malformed: "${rangeStr}"`, 'BAD_CRON');
      lo = Number(ends[0]);
      // "a/n" (no '-') means a..max stepped by n; a bare "a" is just a.
      hi = ends[1] !== undefined ? Number(ends[1]) : (stepStr !== undefined ? max : lo);
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi)) throw bad(`cron ${label} value is not an integer: "${part}"`, 'BAD_CRON');
    if (lo < min || hi > max || lo > hi) throw bad(`cron ${label} value out of range (${min}-${max}): "${part}"`, 'BAD_CRON');
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return set;
}

/**
 * Parse a 5-field cron expression into matcher sets + the day-field "star"
 * flags (needed for the day-of-month / day-of-week OR rule).
 */
export function parseCron(expr) {
  const fields = String(expr).trim().split(/\s+/);
  if (fields.length !== 5) {
    throw bad(`cron must have 5 fields (minute hour day-of-month month day-of-week); got ${fields.length}: "${expr}"`, 'BAD_CRON');
  }
  const minute = parseField(fields[0], 0, 59, 'minute');
  const hour = parseField(fields[1], 0, 23, 'hour');
  const dom = parseField(fields[2], 1, 31, 'day-of-month');
  const month = parseField(fields[3], 1, 12, 'month');
  // day-of-week accepts 0-7 (0 and 7 are both Sunday); normalise 7 -> 0.
  const dowRaw = parseField(fields[4], 0, 7, 'day-of-week');
  const dow = new Set([...dowRaw].map((d) => (d === 7 ? 0 : d)));
  return { minute, hour, dom, month, dow, domStar: fields[2] === '*', dowStar: fields[4] === '*' };
}

// Does the calendar day of `t` (UTC) satisfy the cron's day-of-month / day-of-week
// constraints? Conventional rule: if both are restricted, EITHER matching fires.
function dayMatches(c, t) {
  if (c.domStar && c.dowStar) return true;
  const domOk = c.dom.has(t.getUTCDate());
  const dowOk = c.dow.has(t.getUTCDay()); // 0=Sunday
  if (c.domStar) return dowOk;
  if (c.dowStar) return domOk;
  return domOk || dowOk;
}

const startOfNextDay = (t) => new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + 1, 0, 0));
const startOfNextMonth = (t) => new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1, 0, 0));
const startOfNextHour = (t) => new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate(), t.getUTCHours() + 1, 0));

// The next minute (UTC) strictly after `from` that the cron matches, or null if
// none within the bounded horizon. Whole-unit skips on a mismatch keep this fast
// for ordinary schedules while staying obviously correct.
function nextCronMatch(c, from) {
  // Align to the next whole minute strictly after `from`.
  let t = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), from.getUTCHours(), from.getUTCMinutes()));
  t = new Date(t.getTime() + 60 * 1000);
  const limit = new Date(t.getTime() + CRON_HORIZON_MINUTES * 60 * 1000);

  while (t < limit) {
    if (!c.month.has(t.getUTCMonth() + 1)) { t = startOfNextMonth(t); continue; }
    if (!dayMatches(c, t)) { t = startOfNextDay(t); continue; }
    if (!c.hour.has(t.getUTCHours())) { t = startOfNextHour(t); continue; }
    if (!c.minute.has(t.getUTCMinutes())) { t = new Date(t.getTime() + 60 * 1000); continue; }
    return t.toISOString();
  }
  return null;
}

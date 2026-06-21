// cutover.js
// The cutover (migration go/no-go) approval GATE — pure policy, no I/O, no
// engine. It decides whether a cutover may be marked "approved" given a run's
// verdict, an optional override, and the set of sign-offs collected so far. It
// NEVER reads or alters a count, hash, verdict, or evidence object; the verdict
// is an input the deterministic engine already produced. Keeping the rule here
// (a single pure function) means the HTTP route and the tests evaluate the same
// logic and it cannot drift.
//
// The gate is two independent conditions, both of which must hold to approve:
//   1. Verdict gate — PASS approves; WARN approves ONLY with an explicit
//      override + a non-empty reason; FAIL / ERROR / pending (or any other
//      verdict) can never be approved, and an override does NOT unblock them.
//   2. Sign-off gate — every REQUIRED sign-off role must have been collected.
//      The required set is configurable (per deployment); the default is empty.
//
// Rejecting a cutover (recording a no-go) needs no gate — only approving (a go)
// does — so this module only models the approval decision.

// Normalise a list (or comma-separated string) of sign-off role labels to a
// deduped, lower-cased, trimmed array. Role matching is case-insensitive so
// "Data-Owner" collected satisfies a required "data-owner".
export function normalizeSignoffRoles(value) {
  const arr = Array.isArray(value) ? value : String(value ?? '').split(',');
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const role = String(raw ?? '').trim().toLowerCase();
    if (role && !seen.has(role)) { seen.add(role); out.push(role); }
  }
  return out;
}

/**
 * Evaluate the cutover approval gate.
 * @param {object} input
 * @param {string|null} input.verdict             the run's engine verdict (PASS/WARN/FAIL/ERROR/…)
 * @param {boolean} [input.override]              explicit override of a WARN verdict
 * @param {string|null} [input.overrideReason]    reason justifying the override (required for WARN)
 * @param {string[]} [input.collectedSignoffs]    sign-off roles collected on this run
 * @param {string[]} [input.requiredSignoffs]     sign-off roles the policy requires
 * @returns {{
 *   ok:boolean, verdict:(string|null), verdictEligible:boolean, overrideRequired:boolean,
 *   overrideApplied:boolean, requiredSignoffs:string[], collectedSignoffs:string[],
 *   missingSignoffs:string[], reasons:string[]
 * }}
 */
export function evaluateCutoverGate({
  verdict,
  override = false,
  overrideReason = null,
  collectedSignoffs = [],
  requiredSignoffs = [],
} = {}) {
  const required = normalizeSignoffRoles(requiredSignoffs);
  const collected = normalizeSignoffRoles(collectedSignoffs);
  const collectedSet = new Set(collected);
  const missingSignoffs = required.filter((r) => !collectedSet.has(r));

  const v = String(verdict ?? '').toUpperCase();
  const reasonText = typeof overrideReason === 'string' ? overrideReason.trim() : '';
  const hasReason = reasonText.length > 0;
  const overrideApplied = override === true && hasReason;

  const reasons = [];
  let verdictEligible;
  let overrideRequired = false;

  if (v === 'PASS') {
    verdictEligible = true; // a clean run approves with no override
  } else if (v === 'WARN') {
    overrideRequired = true;
    verdictEligible = overrideApplied;
    if (override !== true) {
      reasons.push('A WARN run requires an explicit override to approve cutover.');
    } else if (!hasReason) {
      reasons.push('An override of a WARN run requires a reason.');
    }
  } else {
    // FAIL, ERROR, pending (null), or anything unrecognised: not approvable, and
    // an override does NOT unblock it. Only PASS or an overridden WARN may go.
    verdictEligible = false;
    reasons.push(`Cutover cannot be approved for a run with verdict ${v || 'NONE'}.`);
  }

  if (missingSignoffs.length) {
    reasons.push(`Missing required sign-off(s): ${missingSignoffs.join(', ')}.`);
  }

  const ok = verdictEligible && missingSignoffs.length === 0;
  return {
    ok,
    verdict: v || null,
    verdictEligible,
    overrideRequired,
    overrideApplied,
    requiredSignoffs: required,
    collectedSignoffs: collected,
    missingSignoffs,
    reasons,
  };
}

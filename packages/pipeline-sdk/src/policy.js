// src/policy.js
// The PIPELINE GATE policy — pure, dependency-free, and the only place that
// turns a verdict into a go/no-go for a CI step or orchestrator task. It reads
// the authoritative verdict the server produced; it never computes or alters a
// verdict, count, hash, or evidence object. Keeping it pure makes the gate
// decision unit-testable in isolation from any HTTP.
//
// Policies (escalating strictness):
//   none — never fail the pipeline on the verdict (report-only).
//   fail — fail on FAIL or ERROR (PASS/WARN proceed). The sensible default for
//          a cutover gate: block a broken or errored migration, allow warnings.
//   warn — fail on WARN, FAIL, or ERROR (only a clean PASS proceeds).
//
// ERROR (the engine/run could not produce a clean verdict) and a MISSING verdict
// (e.g. a run that never reached a terminal state) are blocking under any active
// policy — a pipeline must never proceed on an unknown or errored result.

export const FAIL_ON = Object.freeze(['none', 'fail', 'warn']);

// The verdicts each policy treats as blocking.
const BLOCKING = Object.freeze({
  none: new Set([]),
  fail: new Set(['FAIL', 'ERROR']),
  warn: new Set(['WARN', 'FAIL', 'ERROR']),
});

export function normalizeFailOn(value) {
  const s = String(value ?? 'fail').toLowerCase();
  if (!FAIL_ON.includes(s)) {
    const e = new Error(`fail-on must be one of: ${FAIL_ON.join(', ')} (got "${value}")`);
    e.code = 'BAD_POLICY';
    throw e;
  }
  return s;
}

/**
 * Evaluate the gate for a verdict under a policy.
 * @param {string|null} verdict  the authoritative run verdict (PASS/WARN/FAIL/ERROR) or null
 * @param {string} [failOn]      'none' | 'fail' (default) | 'warn'
 * @returns {{ pass:boolean, failOn:string, verdict:(string|null), reason:string }}
 */
export function evaluateGate(verdict, failOn = 'fail') {
  const policy = normalizeFailOn(failOn);
  const v = verdict == null ? null : String(verdict).toUpperCase();

  if (policy === 'none') {
    return { pass: true, failOn: policy, verdict: v, reason: 'fail-on=none (report-only; gate always passes)' };
  }
  if (!v) {
    return { pass: false, failOn: policy, verdict: v, reason: 'no terminal verdict to evaluate' };
  }
  const blocked = BLOCKING[policy].has(v);
  return {
    pass: !blocked,
    failOn: policy,
    verdict: v,
    reason: blocked
      ? `verdict ${v} violates fail-on=${policy}`
      : `verdict ${v} satisfies fail-on=${policy}`,
  };
}

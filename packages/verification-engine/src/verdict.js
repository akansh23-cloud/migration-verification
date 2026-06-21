// verdict.js
// One place that decides how the NEW finding dimensions (schema drift, declared
// assertions) raise an already-computed engine verdict. Both engines and the
// partition merge call this, so the rule lives once and cannot drift between
// code paths.
//
// It only ever RAISES severity (PASS -> WARN -> FAIL), never lowers it: a clean
// row/aggregate/tolerance result can still be held back by a dropped column or a
// failed business assertion, but a drift can never turn a FAIL into a PASS. No
// model is involved; the mapping from a finding's severity to a verdict floor is
// a fixed table.

const RANK = { PASS: 0, WARN: 1, FAIL: 2 };
const BY_RANK = ['PASS', 'WARN', 'FAIL'];

// A finding severity -> the minimum verdict it forces.
//   critical / high -> FAIL   (data loss / value corruption / broken assertion)
//   medium          -> FAIL   (a retype or RI/uniqueness break is not sign-offable silently)
//   low / cosmetic  -> WARN
function floorFor(severity) {
  switch (severity) {
    case 'critical':
    case 'high':
    case 'medium':
      return 'FAIL';
    case 'low':
    case 'cosmetic':
      return 'WARN';
    default:
      return 'PASS';
  }
}

export function maxVerdict(a, b) {
  return (RANK[b] ?? 0) > (RANK[a] ?? 0) ? b : a;
}

// Raise `verdict` to the floor implied by the highest-severity finding in the
// supplied lists. `lists` is any number of arrays of { severity }.
export function escalateVerdict(verdict, ...lists) {
  let v = verdict;
  for (const list of lists) {
    for (const f of list || []) v = maxVerdict(v, floorFor(f.severity));
  }
  return v;
}

export { RANK as VERDICT_RANK, BY_RANK as VERDICT_BY_RANK };

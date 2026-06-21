// findings.js
// Projects the engine's structured result into a flat list of "findings" — the
// shape a reviewer (and the metadata store / UI) wants: one row per concrete
// problem, with severity, type, the key/column it touches, and the two values.
//
// This is a PROJECTION. It never decides anything: severities and classes come
// straight from the engine's diagnosis and aggregate output. Counts on the run
// record (matched/mismatched/missing/extra) are the source of truth for totals;
// this list is a bounded, representative sample (the engine caps diagnosis
// exemplars), which is exactly what you page through in a UI. The full,
// uncapped result always lives in reconciliation.json.
//
// A finding row:
//   { severity, type, column, key, message, expectedValue, actualValue, diagnosis }
// where expectedValue = source, actualValue = target.

function str(v) {
  if (v === null || v === undefined) return null;
  return typeof v === 'string' ? v : String(v);
}

// Aggregate-gate failures: localise drift to a column before any row work.
function fromAggregate(result) {
  const out = [];
  const checks = result?.aggregate?.checks || [];
  for (const c of checks) {
    if (c.verdict === 'PASS') continue;
    const severity = c.verdict === 'FAIL' ? 'high' : 'low';
    out.push({
      severity,
      type: 'AGGREGATE_' + String(c.check || 'check').toUpperCase(),
      column: c.column || null,
      key: null,
      message: c.detail || 'Aggregate check ' + c.verdict + '.',
      expectedValue: str(Array.isArray(c.source) ? c.source.join(' / ') : c.source),
      actualValue: str(Array.isArray(c.target) ? c.target.join(' / ') : c.target),
      diagnosis: { source: 'aggregate', check: c.check, verdict: c.verdict },
    });
  }
  return out;
}

// Rows present on one side only. Data loss / extraneous rows.
function fromKeyedDiff(result) {
  const out = [];
  const ex = result?.keyedDiff?.exemplars || {};
  for (const key of ex.missingInTarget || []) {
    out.push({
      severity: 'high',
      type: 'ROW_MISSING_IN_TARGET',
      column: null,
      key: str(key),
      message: 'Row exists in source but is absent from target (row dropped).',
      expectedValue: null,
      actualValue: null,
      diagnosis: { source: 'keyedDiff', kind: 'missingInTarget' },
    });
  }
  for (const key of ex.extraInTarget || []) {
    out.push({
      severity: 'high',
      type: 'ROW_EXTRA_IN_TARGET',
      column: null,
      key: str(key),
      message: 'Row exists in target but has no matching source row (fabricated/duplicated).',
      expectedValue: null,
      actualValue: null,
      diagnosis: { source: 'keyedDiff', kind: 'extraInTarget' },
    });
  }
  return out;
}

// Field-level diagnosis: the classified "how it broke" findings.
function fromDiagnosis(result) {
  const out = [];
  const exemplars = result?.diagnosis?.exemplars || [];
  for (const ex of exemplars) {
    for (const f of ex.findings || []) {
      out.push({
        severity: f.severity,
        type: f.class,
        column: f.column || null,
        key: str(ex.key),
        message: f.detail || (result.diagnosis ? '' : ''),
        expectedValue: str(f.source),
        actualValue: str(f.target),
        diagnosis: { source: 'diagnosis', class: f.class, severity: f.severity },
      });
    }
  }
  return out;
}

// Schema drift: a first-class finding type. One row per drifted column.
function fromSchema(result) {
  const out = [];
  const drift = result?.schema?.drift || [];
  for (const d of drift) {
    out.push({
      severity: d.severity,
      type: 'SCHEMA_DRIFT_' + d.kind, // SCHEMA_DRIFT_COLUMN_ADDED / _DROPPED / _RETYPED
      column: d.column || null,
      key: null,
      message: d.detail,
      expectedValue: str(d.sourceType),
      actualValue: str(d.targetType),
      diagnosis: { source: 'schema', kind: d.kind, severity: d.severity },
    });
  }
  return out;
}

// Declarative assertions: one row per FAILED assertion (passing ones are not
// findings). Carries a few capped exemplars inline so triage has a starting key.
function fromAssertions(result) {
  const out = [];
  const findings = result?.assertions?.findings || [];
  for (const a of findings) {
    if (a.ok) continue;
    const firstEx = (a.exemplars && a.exemplars[0]) || null;
    out.push({
      severity: a.severity,
      type: a.type, // ASSERTION_COLUMN_COMPARE / _ROW / _REFERENTIAL_INTEGRITY / _UNIQUE / _CARDINALITY / _AGGREGATE
      column: a.column || (Array.isArray(a.columns) ? a.columns.join('+') : null),
      key: firstEx ? str(firstEx.key) : null,
      message: a.message,
      expectedValue: null,
      actualValue: a.violations != null ? String(a.violations) + ' violation(s)' : null,
      diagnosis: { source: 'assertion', subtype: a.subtype, severity: a.severity, violations: a.violations ?? null },
    });
  }
  return out;
}

const SEV_RANK = { critical: 4, high: 3, medium: 2, low: 1, cosmetic: 0 };

// Build the full ordered findings list for a result. Highest severity first.
export function deriveFindings(result) {
  const all = [
    ...fromSchema(result),
    ...fromAggregate(result),
    ...fromKeyedDiff(result),
    ...fromDiagnosis(result),
    ...fromAssertions(result),
  ];
  all.sort((a, b) => (SEV_RANK[b.severity] ?? 0) - (SEV_RANK[a.severity] ?? 0));
  return all;
}

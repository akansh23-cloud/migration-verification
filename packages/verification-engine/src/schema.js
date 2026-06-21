// schema.js
// Schema-drift detection, as a FIRST-CLASS, deterministic finding type.
//
// The engine already reports which columns exist only on one side
// (summary.columnsOnlyInSource / columnsOnlyInTarget). That is presence drift.
// This module turns presence drift into named findings AND adds the dimension
// the row/aggregate path cannot see on its own: a column that exists on BOTH
// sides but changed TYPE (e.g. NUMBER(12,2) migrated as VARCHAR, or DATE as
// TIMESTAMP). A retype is a classic silent-corruption vector — it can pass a
// value compare while breaking joins, arithmetic, or downstream contracts — so
// it deserves to be surfaced explicitly, not buried.
//
// Everything here is a pure function of the two column lists and the two
// declared type maps. No model, no heuristic touches a verdict — a drift is a
// drift by string identity of the declared types (after a light normalisation
// that only collapses whitespace/case and synonymous spellings, never widens or
// narrows a type). Determinism: identical schemas in, identical findings out;
// findings are emitted in a fixed (column-sorted) order so the evidence hash is
// reproducible and a partitioned run — where the schema is identical in every
// partition — merges to the same block trivially.

export const SCHEMA_DRIFT = Object.freeze({
  COLUMN_ADDED:   { kind: 'COLUMN_ADDED',   severity: 'low',    summary: 'Column exists on target but not on source (added by the migration).' },
  COLUMN_DROPPED: { kind: 'COLUMN_DROPPED', severity: 'high',   summary: 'Column exists on source but not on target (dropped by the migration — potential data loss).' },
  COLUMN_RETYPED: { kind: 'COLUMN_RETYPED', severity: 'medium', summary: 'Column exists on both sides but its declared type changed.' },
});

// Light, value-preserving normalisation of a declared type name purely for the
// purpose of deciding "is this the same declared type". It collapses case and
// whitespace and a few exactly-synonymous spellings. It deliberately does NOT
// equate types of different width/precision (NUMBER(12,2) != NUMBER(10,0)) or
// different families (INT != VARCHAR): those ARE drift and must be reported.
const TYPE_SYNONYMS = new Map([
  ['integer', 'int'],
  ['int4', 'int'],
  ['int8', 'bigint'],
  ['int2', 'smallint'],
  ['decimal', 'numeric'],
  ['number', 'numeric'],
  ['varchar2', 'varchar'],
  ['character varying', 'varchar'],
  ['char varying', 'varchar'],
  ['bool', 'boolean'],
  ['float8', 'double'],
  ['double precision', 'double'],
  ['float4', 'real'],
  ['timestamptz', 'timestamp with time zone'],
  ['datetime', 'timestamp'],
]);

export function normalizeType(typeName) {
  if (typeName == null) return null;
  let s = String(typeName).trim().toLowerCase().replace(/\s+/g, ' ');
  if (s === '') return null;
  // normalise the base name (before any precision/length parens) via synonyms,
  // keeping the parenthesised precision/length intact so width drift is kept.
  const m = s.match(/^([a-z0-9 _]+?)\s*(\([^)]*\))?$/);
  if (m) {
    const base = m[1].trim();
    const paren = m[2] || '';
    const canonBase = TYPE_SYNONYMS.get(base) || base;
    s = (canonBase + paren).replace(/\s+/g, ' ').trim();
  }
  return s;
}

// Compare two schemas. Returns a stable, fully-described drift block.
//   srcCols / tgtCols : ordered column-name arrays (from RowSource.columns())
//   srcTypes / tgtTypes : optional { col: 'DECLARED TYPE' } maps. Retype is only
//     asserted for columns present in BOTH type maps (otherwise type is unknown
//     on a side and we cannot claim drift without guessing).
//   excludeColumns : columns the run was told to ignore are excluded from drift.
export function diffSchema(srcCols, tgtCols, { srcTypes = {}, tgtTypes = {}, excludeColumns = [] } = {}) {
  const excluded = new Set(excludeColumns || []);
  const src = (srcCols || []).filter((c) => !excluded.has(c));
  const tgt = (tgtCols || []).filter((c) => !excluded.has(c));
  const srcSet = new Set(src);
  const tgtSet = new Set(tgt);

  const findings = [];

  // dropped: in source, not in target (sorted for a stable hash)
  for (const c of [...src].filter((c) => !tgtSet.has(c)).sort()) {
    findings.push({
      column: c,
      kind: SCHEMA_DRIFT.COLUMN_DROPPED.kind,
      severity: SCHEMA_DRIFT.COLUMN_DROPPED.severity,
      sourceType: srcTypes[c] ?? null,
      targetType: null,
      detail: SCHEMA_DRIFT.COLUMN_DROPPED.summary,
    });
  }
  // added: in target, not in source
  for (const c of [...tgt].filter((c) => !srcSet.has(c)).sort()) {
    findings.push({
      column: c,
      kind: SCHEMA_DRIFT.COLUMN_ADDED.kind,
      severity: SCHEMA_DRIFT.COLUMN_ADDED.severity,
      sourceType: null,
      targetType: tgtTypes[c] ?? null,
      detail: SCHEMA_DRIFT.COLUMN_ADDED.summary,
    });
  }
  // retyped: present on both sides, declared type known on both, and different
  for (const c of [...src].filter((c) => tgtSet.has(c)).sort()) {
    const st = srcTypes[c];
    const tt = tgtTypes[c];
    if (st == null || tt == null) continue; // type unknown on a side -> cannot claim drift
    if (normalizeType(st) !== normalizeType(tt)) {
      findings.push({
        column: c,
        kind: SCHEMA_DRIFT.COLUMN_RETYPED.kind,
        severity: SCHEMA_DRIFT.COLUMN_RETYPED.severity,
        sourceType: st,
        targetType: tt,
        detail: `Declared type changed: ${st} → ${tt}.`,
      });
    }
  }

  const counts = { added: 0, dropped: 0, retyped: 0 };
  for (const f of findings) {
    if (f.kind === 'COLUMN_ADDED') counts.added++;
    else if (f.kind === 'COLUMN_DROPPED') counts.dropped++;
    else if (f.kind === 'COLUMN_RETYPED') counts.retyped++;
  }
  return {
    ok: findings.length === 0,
    counts,
    columnsOnlyInSource: [...src].filter((c) => !tgtSet.has(c)),
    columnsOnlyInTarget: [...tgt].filter((c) => !srcSet.has(c)),
    drift: findings,
  };
}

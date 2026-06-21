// connectors/util.js
// Small bits shared by every warehouse connector. Kept here (a) to avoid
// duplicating the column-casing logic across drivers and (b) because it is the
// one piece of connector behaviour that CAN be unit-tested without a live
// database, so it is.
//
// Warehouses disagree on the case of returned column names: Snowflake
// upper-cases unquoted identifiers, Spark/Databricks generally lower-cases them.
// The harness matches rows to the user-supplied column names, so a connector
// folds names to a predictable form. The default lower-cases; a caller can pass
// a custom rowTransform to alias or reshape instead.

export function makeRowTransform({ lowerCaseColumns = true, rowTransform = null } = {}) {
  if (typeof rowTransform === 'function') return rowTransform;
  if (!lowerCaseColumns) return (row) => row;
  return (row) => {
    const out = {};
    for (const k of Object.keys(row)) out[k.toLowerCase()] = row[k];
    return out;
  };
}

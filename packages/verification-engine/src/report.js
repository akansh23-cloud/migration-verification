// report.js
// Renders a reconciliation result into a self-contained HTML report — the
// evidence artifact. This is the sales guarantee made tangible: "table X was
// proven correct to this coverage, here is what we checked and what we found."
// It is a projection of the JSON result; the JSON is the product.
//
// Visual language matches the assessment report deliberately (same indigo
// accent, mono-for-data "engineering instrument" look) so the two artifacts
// read as one product line. No external fonts, scripts, or storage.

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function num(n) { return Number(n).toLocaleString('en-US'); }
function pct(x) { return `${(x * 100).toPrecision(3)}%`; }

const VERDICT = {
  PASS: { cls: 'ok', word: 'Pass', blurb: 'No discrepancy found at the coverage stated below.' },
  WARN: { cls: 'warn', word: 'Pass with caveats', blurb: 'No data discrepancy found, but read the caveats — coverage or keying needs a sign-off.' },
  FAIL: { cls: 'bad', word: 'Fail', blurb: 'Discrepancies were found. The migration of this table is not yet proven correct.' },
};

function statGrid(r) {
  const d = r.keyedDiff;
  const cell = (n, l, cls = '') => `<div class="cell"><div class="n ${cls}">${n}</div><div class="l">${l}</div></div>`;
  return `<div class="grid">
    ${cell(num(d.matched), 'rows matched', 'pos')}
    ${cell(num(d.mismatched), 'value mismatches', d.mismatched ? 'neg' : '')}
    ${cell(num(d.missingInTarget), 'missing in target', d.missingInTarget ? 'neg' : '')}
    ${cell(num(d.extraInTarget), 'extra in target', d.extraInTarget ? 'neg' : '')}
  </div>`;
}

function coverageSection(r) {
  const c = r.coverage;
  if (c.mode === 'full') {
    return `<section><div class="eyebrow">Coverage</div>
      <h2>Full — every row hashed</h2>
      <p class="lead-sm">${esc(c.note)}</p></section>`;
  }
  return `<section><div class="eyebrow">Coverage</div>
    <h2>Deterministic sample · ${pct(c.rate)} of rows</h2>
    <p class="lead-sm">${esc(c.note)}</p>
    <table class="kv">
      <tr><td>Sampled (source / target)</td><td class="mono num">${num(c.actualSourceSampled)} / ${num(c.actualTargetSampled)}</td></tr>
      <tr><td>Detection floor (≥99% for a defect of this size)</td><td class="mono num">${num(c.detectionFloor99)} rows</td></tr>
      ${c.sqlPredicate ? `<tr><td>Pushdown predicate</td><td class="mono">${esc(c.sqlPredicate)}</td></tr>` : ''}
    </table>
    <div class="callout subtle">The sample is selected by a hash of each row's key, so the source and target independently pick the <em>same</em> rows — unlike <code>LIMIT</code> or <code>TABLESAMPLE</code>, which would compare unrelated rows and prove nothing.</div>
  </section>`;
}

function aggregateSection(r) {
  const checks = r.aggregate.checks;
  const fails = checks.filter((c) => c.verdict !== 'PASS');
  const rc = r.aggregate.rowCount;
  const rcRow = `<tr class="${rc.match ? '' : 'failrow'}"><td class="mono">row_count</td><td></td>
    <td class="mono num">${num(rc.source)}</td><td class="mono num">${num(rc.target)}</td>
    <td><span class="badge ${rc.match ? 'ok' : 'bad'}">${rc.match ? 'match' : 'differ'}</span></td></tr>`;
  const rows = fails.filter((c) => c.check !== 'row_count').map((c) => `
    <tr class="failrow">
      <td class="mono">${esc(c.check)}</td>
      <td class="mono col">${esc(c.column || '')}</td>
      <td class="mono num">${esc(Array.isArray(c.source) ? c.source.join(' / ') : c.source ?? '')}</td>
      <td class="mono num">${esc(Array.isArray(c.target) ? c.target.join(' / ') : c.target ?? '')}</td>
      <td><span class="badge ${c.verdict === 'WARN' ? 'warn' : 'bad'}">${c.verdict}</span></td>
    </tr>
    <tr class="detailrow"><td colspan="5" class="note">${esc(c.detail)}</td></tr>`).join('');
  const clean = fails.length === 0 || (fails.length === 1 && fails[0].check === 'row_count' && rc.match);
  return `<section><div class="eyebrow">Cheap gate · one scan each side</div>
    <h2>Aggregate reconciliation</h2>
    <p class="lead-sm">Row count, per-column SUM/MIN/MAX, non-null counts, and order-independent value-set fingerprints — computed in a single pass and compared before any row-level work.</p>
    <table class="map">
      <thead><tr><th>Check</th><th>Column</th><th>Source</th><th>Target</th><th></th></tr></thead>
      <tbody>${rcRow}${rows || (clean ? '<tr><td colspan="5" class="note">All per-column aggregates matched.</td></tr>' : '')}</tbody>
    </table>
  </section>`;
}

// Schema drift — added / dropped / retyped columns, a first-class finding type.
// Rendered only when the engine produced a schema block (it always does now),
// and only shows the table when there is drift; a clean schema is a one-liner.
function schemaSection(r) {
  if (!r.schema) return '';
  const drift = r.schema.drift || [];
  if (!drift.length) {
    return `<section><div class="eyebrow">Schema</div>
      <h2>Schema drift</h2>
      <p class="lead-sm">No column was added, dropped, or retyped between source and target.</p></section>`;
  }
  const sevBadge = (s) => `<span class="badge ${s === 'high' || s === 'critical' ? 'bad' : s === 'medium' ? 'warn' : 'warn'}">${esc(s)}</span>`;
  const kindWord = { COLUMN_ADDED: 'added', COLUMN_DROPPED: 'dropped', COLUMN_RETYPED: 'retyped' };
  const rows = drift.map((d) => `
    <tr class="failrow">
      <td class="mono col">${esc(d.column)}</td>
      <td class="mono">${esc(kindWord[d.kind] || d.kind)}</td>
      <td class="mono">${esc(d.sourceType ?? '—')}</td>
      <td class="mono">${esc(d.targetType ?? '—')}</td>
      <td>${sevBadge(d.severity)}</td>
    </tr>`).join('');
  const c = r.schema.counts || {};
  return `<section><div class="eyebrow">Schema</div>
    <h2>Schema drift — ${num(c.dropped || 0)} dropped · ${num(c.added || 0)} added · ${num(c.retyped || 0)} retyped</h2>
    <p class="lead-sm">A column present on source but absent on target is potential data loss; a declared-type change can break joins, arithmetic, and downstream contracts while still passing a value compare.</p>
    <table class="map">
      <thead><tr><th>Column</th><th>Drift</th><th>Source type</th><th>Target type</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </section>`;
}

// Declarative assertions — per-column profiles, referential integrity,
// uniqueness/cardinality, business + aggregate rules. Rendered only when rules
// were configured. Passing and failing rules are both listed so a reviewer sees
// the whole contract that was checked, not only the breaks.
function assertionsSection(r) {
  const a = r.assertions;
  if (!a || !Array.isArray(a.findings) || !a.findings.length) return '';
  const sevBadge = (s, ok) => ok
    ? '<span class="badge ok">pass</span>'
    : `<span class="badge ${s === 'high' || s === 'critical' || s === 'medium' ? 'bad' : 'warn'}">${esc(s)}</span>`;
  const rows = a.findings.map((f) => `
    <tr class="${f.ok ? '' : 'failrow'}">
      <td class="mono">${esc(f.type.replace(/^ASSERTION_/, '').toLowerCase())}</td>
      <td class="mono col">${esc(f.column || (Array.isArray(f.columns) ? f.columns.join('+') : ''))}</td>
      <td class="mono">${esc(f.subtype || '')}</td>
      <td>${sevBadge(f.severity, f.ok)}</td>
    </tr>
    <tr class="detailrow"><td colspan="4" class="note">${esc(f.message)}</td></tr>`).join('');
  return `<section><div class="eyebrow">Rules</div>
    <h2>Declarative assertions — ${num(a.failed)} failing of ${num(a.evaluated)}</h2>
    <p class="lead-sm">Per-column equality/tolerance profiles, referential integrity, uniqueness/cardinality, and user-defined business + aggregate assertions — every one evaluated by deterministic code, never a model.</p>
    <table class="map">
      <thead><tr><th>Rule</th><th>Column(s)</th><th>Profile</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </section>`;
}

function exemplarSection(r) {
  const d = r.keyedDiff;
  const t = r.tolerance;
  const blocks = [];
  if (d.exemplars.mismatched.length) {
    blocks.push(`<div class="ex"><div class="exh mono">Value mismatches (showing ${d.exemplars.mismatched.length})</div>
      <ul class="keys">${d.exemplars.mismatched.map((m) => `<li class="mono">key ${esc(m.key)}</li>`).join('')}</ul></div>`);
  }
  if (d.exemplars.missingInTarget.length) {
    blocks.push(`<div class="ex"><div class="exh mono">Missing in target (showing ${d.exemplars.missingInTarget.length})</div>
      <ul class="keys">${d.exemplars.missingInTarget.map((k) => `<li class="mono">key ${esc(k)}</li>`).join('')}</ul></div>`);
  }
  if (d.exemplars.extraInTarget.length) {
    blocks.push(`<div class="ex"><div class="exh mono">Extra in target (showing ${d.exemplars.extraInTarget.length})</div>
      <ul class="keys">${d.exemplars.extraInTarget.map((k) => `<li class="mono">key ${esc(k)}</li>`).join('')}</ul></div>`);
  }
  if (t.exemplars.length) {
    blocks.push(`<div class="ex"><div class="exh mono">Out-of-tolerance numerics (showing ${t.exemplars.length})</div>
      <ul class="keys">${t.exemplars.map((e) => `<li class="mono">key ${esc(e.key)} — ${e.mismatches.map((m) => `${esc(m.column)} Δ${m.absDiff != null ? m.absDiff.toPrecision(3) : '?'}`).join(', ')}</li>`).join('')}</ul></div>`);
  }
  if (!blocks.length) return '';
  return `<section><div class="eyebrow">Evidence</div>
    <h2>Discrepancy exemplars</h2>
    <p class="lead-sm">Capped samples of what failed, by key, so the owner can pull the exact rows.</p>
    ${blocks.join('')}</section>`;
}

const SEV_COLOR = { cosmetic: 'var(--faint)', low: 'var(--ok)', medium: 'var(--warn)', high: 'var(--bad)', critical: 'var(--bad)' };

function diagnosisSection(r) {
  const d = r.diagnosis;
  if (!d || !d.findingsTotal) return '';
  const sev = d.severityHeadline.bySeverity;
  const order = ['critical', 'high', 'medium', 'low', 'cosmetic'];
  const chips = order.filter((k) => sev[k]).map((k) =>
    `<span class="chip" style="border-color:${SEV_COLOR[k]};color:${SEV_COLOR[k]}">${sev[k]} ${k}</span>`).join('');
  const rows = d.byClass.map((c) => {
    const ex = c.example;
    return `<tr>
      <td class="mono"><span class="sev" style="background:${SEV_COLOR[c.severity]}"></span>${esc(c.severity)}</td>
      <td class="mono">${esc(c.class)}</td>
      <td class="num mono">${c.count}</td>
      <td>${esc(c.summary)}<div class="exg mono">${esc(ex.key)} · ${esc(ex.column)}: ${esc(String(ex.detail))}</div></td>
    </tr>`;
  }).join('');
  const sampledNote = d.diagnosedSample
    ? `<p class="lead-sm">Classification covers the first ${d.keysDiagnosed} divergent rows (capped); counts are a lower bound.</p>` : '';
  return `<section><div class="eyebrow accent">Diagnosis</div>
    <h2>What went wrong, and how much it matters</h2>
    <div class="callout"><strong>${esc(d.severityHeadline.interpretation)}</strong></div>
    <div class="chips">${chips}</div>
    ${sampledNote}
    <table class="agg"><thead><tr><th>Severity</th><th>Class</th><th class="num">Rows</th><th>Meaning · example</th></tr></thead>
    <tbody>${rows}</tbody></table>
    <p class="lead-sm">Divergences are classified by deterministic rules; the taxonomy grows as new corruption patterns are seen in the field.</p>
  </section>`;
}

function methodSection(r) {
  const s = r.summary;
  const li = (m, w, dd) => `<li><span class="mono vm">${esc(m)}</span><span class="vw">${esc(w)}</span><div class="vd">${esc(dd)}</div></li>`;
  return `<section class="ver-block"><div class="eyebrow accent">What was checked</div>
    <h2>Verification methods applied</h2>
    <ul class="methods">
      ${li('Row-count reconciliation', 'always', 'Source and target row counts compared as the first gate.')}
      ${li('Per-column aggregate reconciliation', 'always', 'SUM/MIN/MAX over numerics, non-null counts, and order-independent value-set fingerprints over the rest.')}
      ${li('Keyed full-row hash diff', s.keyMode === 'keyed' ? `key (${(s.keyColumns || []).join(', ')})` : 'keyless (full-row set hash)', s.keyMode === 'keyed' ? `Each row framed and hashed on its key; ${r.coverage.mode === 'full' ? 'every row' : 'a deterministic key-hash sample'} compared.` : 'No key supplied: rows hashed as a multiset, which proves set equality but cannot localise which row differs.')}
      ${s.toleranceColumns && s.toleranceColumns.length ? li('Tolerance-based numeric compare', `columns: ${s.toleranceColumns.join(', ')}`, `Approximate numerics excluded from the row hash and compared within atol=${r.tolerance.atol}, rtol=${r.tolerance.rtol}.`) : ''}
      ${li('Hashed columns', `${(s.hashedColumns || []).length} of ${(s.comparedColumns || []).length}`, `Row hash covers: ${(s.hashedColumns || []).join(', ') || '—'}.`)}
    </ul>
  </section>`;
}

export function renderReport(r) {
  const v = VERDICT[r.verdict] || VERDICT.WARN;
  const label = r.meta.tableLabel ? esc(r.meta.tableLabel) : `${esc(r.meta.source)} → ${esc(r.meta.target)}`;
  const colNote = r.summary.columnsOnlyInSource.length || r.summary.columnsOnlyInTarget.length
    ? `<div class="callout"><strong>Column set differs.</strong> ${r.summary.columnsOnlyInSource.length ? `Only in source: <code>${r.summary.columnsOnlyInSource.map(esc).join('</code>, <code>')}</code>. ` : ''}${r.summary.columnsOnlyInTarget.length ? `Only in target: <code>${r.summary.columnsOnlyInTarget.map(esc).join('</code>, <code>')}</code>. ` : ''}Comparison ran over the shared columns only.</div>`
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Reconciliation — ${label}</title>
<style>
  :root{
    --ink:#14181F; --slate:#5A6573; --faint:#8A94A3; --line:#E4E8EE;
    --bg:#FAFBFC; --panel:#FFFFFF; --accent:#3D4ED1; --accent-d:#2E3BA8;
    --bad:#C8463A; --bad-bg:#FBE9E7; --warn:#B8761B; --warn-bg:#FBF1E1;
    --ok:#2F8A5B; --ok-bg:#E7F4EC;
    --sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
    --mono:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace;
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);font-family:var(--sans);font-size:14.5px;line-height:1.62;-webkit-font-smoothing:antialiased}
  .wrap{max-width:880px;margin:0 auto;padding:0 28px 80px}
  .mono{font-family:var(--mono);font-variant-ligatures:none}
  header.top{padding:52px 0 28px;border-bottom:1px solid var(--line)}
  .kicker{font-family:var(--mono);font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:var(--accent);margin:0 0 14px}
  h1{font-size:30px;line-height:1.18;letter-spacing:-.015em;font-weight:700;margin:0 0 14px;max-width:20ch}
  .route{font-family:var(--mono);font-size:13px;color:var(--slate);display:flex;gap:10px;align-items:center;flex-wrap:wrap}
  .route b{color:var(--ink)} .route .sep{color:var(--accent)}
  .by{font-family:var(--mono);font-size:12px;color:var(--faint);margin-top:8px}
  section{padding:34px 0;border-bottom:1px solid var(--line)}
  .eyebrow{font-family:var(--mono);font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:var(--faint);margin:0 0 6px}
  .eyebrow.accent{color:var(--accent)}
  h2{font-size:20px;letter-spacing:-.01em;font-weight:650;margin:0 0 14px}
  h2 + .lead-sm{margin-top:-4px}
  .lead-sm{font-size:14px;color:var(--slate);margin:0 0 18px;max-width:66ch}
  .verdict{display:flex;align-items:center;gap:16px;margin:6px 0 0}
  .vbadge{font-family:var(--mono);font-size:13px;font-weight:700;padding:8px 16px;border-radius:8px;text-transform:uppercase;letter-spacing:.06em}
  .vbadge.ok{background:var(--ok-bg);color:var(--ok);border:1px solid #BFE3CD}
  .vbadge.warn{background:var(--warn-bg);color:var(--warn);border:1px solid #EBD7AE}
  .vbadge.bad{background:var(--bad-bg);color:var(--bad);border:1px solid #F0C4BD}
  .vblurb{font-size:14px;color:var(--slate);max-width:52ch}
  .grid{display:grid;grid-template-columns:repeat(4,1fr);gap:0;border:1px solid var(--line);border-radius:8px;overflow:hidden;margin-top:22px}
  .grid .cell{padding:16px;border-right:1px solid var(--line)}
  .grid .cell:last-child{border-right:none}
  .grid .n{font-family:var(--mono);font-size:24px;font-weight:600;letter-spacing:-.02em}
  .grid .n.pos{color:var(--ok)} .grid .n.neg{color:var(--bad)}
  .grid .l{font-size:12px;color:var(--slate);margin-top:2px}
  table.kv{width:100%;border-collapse:collapse;margin-top:6px}
  table.kv td{padding:8px 0;border-top:1px solid var(--line);font-size:14px}
  table.kv td.num,table.kv td.mono{text-align:right;color:var(--slate)}
  table.kv tr:first-child td{border-top:none}
  .callout{margin:18px 0 0;padding:13px 15px;background:var(--bad-bg);border-left:3px solid var(--bad);border-radius:0 6px 6px 0;font-size:13.5px;color:#5a241e}
  .callout.subtle{background:#F4F6F9;border-left-color:var(--faint);color:var(--slate)}
  .callout code{font-family:var(--mono);background:rgba(0,0,0,.05);padding:1px 5px;border-radius:4px}
  table.map{width:100%;border-collapse:collapse;font-size:13px}
  table.map th{text-align:left;font-family:var(--mono);font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:var(--faint);font-weight:600;padding:0 10px 7px;border-bottom:1px solid var(--line)}
  table.map td{padding:8px 10px;border-bottom:1px solid #F0F2F6;vertical-align:top}
  table.map td.col{color:var(--ink)}
  table.map tr.detailrow td{border-bottom:1px solid #F0F2F6;padding-top:0}
  .note{font-family:var(--sans);font-size:12px;color:var(--slate);line-height:1.45}
  .badge{font-family:var(--mono);font-size:11px;font-weight:600;padding:3px 9px;border-radius:20px;text-transform:uppercase;letter-spacing:.04em}
  .badge.ok{background:var(--ok-bg);color:var(--ok)} .badge.warn{background:var(--warn-bg);color:var(--warn)} .badge.bad{background:var(--bad-bg);color:var(--bad)}
  .ex{margin:14px 0 0;padding:12px 14px;border:1px solid var(--line);border-radius:8px;background:var(--panel)}
  .exh{font-size:12px;color:var(--bad);margin-bottom:6px;font-weight:600}
  ul.keys{margin:0;padding:0;list-style:none;columns:2;font-size:12px}
  ul.keys li{color:var(--slate);padding:2px 0}
  .chips{display:flex;flex-wrap:wrap;gap:8px;margin:16px 0 6px}
  .chip{font-family:var(--mono);font-size:11px;letter-spacing:.04em;text-transform:uppercase;padding:3px 9px;border:1px solid;border-radius:999px}
  .sev{display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:7px;vertical-align:middle}
  .exg{color:var(--faint);font-size:11.5px;margin-top:3px}
  ul.methods{margin:0;padding:0;list-style:none}
  ul.methods li{padding:9px 0;border-top:1px dotted var(--line)}
  ul.methods li:first-child{border-top:none}
  .vm{font-size:13px;font-weight:600;color:var(--ink)} .vw{font-size:12px;color:var(--faint);margin-left:8px}
  .vd{font-size:12.5px;color:var(--slate);margin-top:2px;max-width:64ch}
  footer{padding-top:30px;font-size:12px;color:var(--faint);line-height:1.6}
  @media (max-width:560px){ .grid{grid-template-columns:repeat(2,1fr)} ul.keys{columns:1} h1{font-size:25px} }
  @media print{ body{background:#fff;font-size:11pt} .wrap{max-width:none;padding:0} section{break-inside:avoid}
    .vbadge,.badge,.grid .n,.callout{-webkit-print-color-adjust:exact;print-color-adjust:exact} }
</style></head>
<body><div class="wrap">
  <header class="top">
    <p class="kicker">Reconciliation evidence</p>
    <h1>${label}</h1>
    <div class="verdict">
      <span class="vbadge ${v.cls}">${v.word}</span>
      <span class="vblurb">${esc(v.blurb)}</span>
    </div>
    <div class="route" style="margin-top:18px">
      <span><b>${num(r.summary.rowCount.source)}</b> source rows</span><span class="sep">·</span>
      <span><b>${num(r.summary.rowCount.target)}</b> target rows</span><span class="sep">·</span>
      <span>${(r.summary.comparedColumns || []).length} columns compared</span>
    </div>
    <div class="by">verification-harness v${esc(r.meta.version)} · ${esc(r.meta.generatedAt)} · ${num(r.timings.totalMs)} ms</div>
  </header>
  ${statGrid(r)}
  ${colNote}
  ${schemaSection(r)}
  ${coverageSection(r)}
  ${aggregateSection(r)}
  ${assertionsSection(r)}
  ${diagnosisSection(r)}
  ${exemplarSection(r)}
  ${methodSection(r)}
  <footer>
    Reconciliation is computed by deterministic engines: hashing, decimal arithmetic, and tolerance rules in <code>src/</code>.
    No language model is in the verdict path — a model may only phrase prose, never decide pass or fail.
    Coverage, thresholds, and tolerances are printed above so they can be challenged and tightened.
  </footer>
</div></body></html>`;
}

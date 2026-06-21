// rowsource.js
// The connector seam. The engine never talks to a database directly; it
// consumes a RowSource — anything that yields plain records (objects keyed by
// column name) and can report its columns. This mirrors the assessment agent's
// design: the hard part (the engine) is data-source-agnostic, and the easy,
// swappable part (where the rows come from) is isolated here.
//
// Shipped adapters read files so the harness runs and is testable end-to-end
// with no database:
//   * csvSource(path)         — RFC-4180-ish CSV with a header row
//   * jsonlSource(path)       — one JSON object per line
//   * arraySource(rows, cols) — in-memory (tests, embedding)
//
// A production deployment adds a sqlSource(connection, query) that issues
// `SELECT <cols> FROM <table> [WHERE <sample predicate>]` and yields rows — it
// implements the SAME interface, so reconcile.js does not change. For tables
// too large to hold a key map in memory, a sorted SELECT (ORDER BY key) feeds
// a streaming merge-join variant; the per-row hashing in rowhash.js is reused
// unchanged.
//
// A RowSource is { columns(): string[], rows(): Iterable<object>, name }.
// rows() must be re-iterable (the engine may scan more than once: once for
// aggregates, once for the keyed diff) — file adapters re-read the file.

import fs from 'node:fs';

// --- CSV --------------------------------------------------------------------

// Minimal correct CSV parse: handles quoted fields, embedded commas, embedded
// newlines, and doubled quotes ("" -> "). Not a full dialect engine, but
// correct for the common warehouse-export case. Returns array of string cells.
function parseCsvLineState(text, start) {
  const cells = [];
  let cur = '';
  let i = start;
  let inQuotes = false;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = false;
      } else cur += ch;
    } else {
      if (ch === '"') inQuotes = true;
      else if (ch === ',') { cells.push(cur); cur = ''; }
      else if (ch === '\n') { i++; break; }
      else if (ch === '\r') { /* skip, handle CRLF */ }
      else cur += ch;
    }
  }
  cells.push(cur);
  return { cells, next: i, eof: i >= text.length };
}

function* parseCsvRecords(text) {
  // first record = header
  let pos = 0;
  const first = parseCsvLineState(text, pos);
  const header = first.cells.map((h) => h.trim());
  pos = first.next;
  if (first.eof && header.length === 1 && header[0] === '') return;
  while (pos < text.length) {
    const { cells, next, eof } = parseCsvLineState(text, pos);
    pos = next;
    if (eof && cells.length === 1 && cells[0] === '') break;
    const rec = {};
    for (let c = 0; c < header.length; c++) rec[header[c]] = cells[c] ?? '';
    yield rec;
    if (eof) break;
  }
}

export function csvSource(path) {
  let headerCache = null;
  function readText() { return fs.readFileSync(path, 'utf8'); }
  return {
    name: path,
    columns() {
      if (headerCache) return headerCache;
      const text = readText();
      const { cells } = parseCsvLineState(text, 0);
      headerCache = cells.map((h) => h.trim());
      return headerCache;
    },
    *rows() {
      yield* parseCsvRecords(readText());
    },
  };
}

// --- JSONL ------------------------------------------------------------------

export function jsonlSource(path) {
  let cols = null;
  return {
    name: path,
    columns() {
      if (cols) return cols;
      const text = fs.readFileSync(path, 'utf8');
      const firstLine = text.split('\n').find((l) => l.trim().length);
      cols = firstLine ? Object.keys(JSON.parse(firstLine)) : [];
      return cols;
    },
    *rows() {
      const text = fs.readFileSync(path, 'utf8');
      for (const line of text.split('\n')) {
        const t = line.trim();
        if (t) yield JSON.parse(t);
      }
    },
  };
}

// --- in-memory --------------------------------------------------------------

export function arraySource(rows, columns, name = 'memory') {
  const cols = columns || (rows[0] ? Object.keys(rows[0]) : []);
  return {
    name,
    columns() { return cols; },
    *rows() { yield* rows; },
  };
}

// Pick a source adapter from a file extension.
export function sourceFromPath(path) {
  if (/\.jsonl$/i.test(path)) return jsonlSource(path);
  if (/\.csv$/i.test(path)) return csvSource(path);
  // default: try csv
  return csvSource(path);
}

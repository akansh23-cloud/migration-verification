// drivers/sqlite.js
// The SQLite driver: an async façade over Node's built-in node:sqlite
// (Node >= 22.5), so the dev default needs no native build. node:sqlite is
// synchronous; the methods return resolved promises so the store can be written
// once, async, over both SQLite and Postgres. Placeholders are '?', which
// node:sqlite uses natively (the Postgres driver rewrites '?' -> '$n').
//
// node:sqlite still prints one experimental warning on first use; we silence
// ONLY that specific warning. The atomic queue claim uses BEGIN IMMEDIATE so
// two workers sharing one file cannot claim the same run.

const origEmitWarning = process.emitWarning;
process.emitWarning = function (warning, ...args) {
  const text = typeof warning === 'string' ? warning : warning?.message || '';
  const type = args[0] && typeof args[0] === 'object' ? args[0].type : args[0];
  if (type === 'ExperimentalWarning' && /SQLite/i.test(text)) return;
  return origEmitWarning.call(process, warning, ...args);
};

const { DatabaseSync } = await import('node:sqlite');

// Build a transaction-scoped query handle (same shape the store sees on the
// driver). For SQLite every call is synchronous under the hood.
function txHandle(db) {
  return {
    forUpdateSkipLocked: '', // SQLite serialises writers via BEGIN IMMEDIATE
    async run(sql, params = []) { return { changes: db.prepare(sql).run(...params).changes }; },
    async get(sql, params = []) { return db.prepare(sql).get(...params); },
    async all(sql, params = []) { return db.prepare(sql).all(...params); },
  };
}

export async function createSqliteDriver(config = {}) {
  const url = config.url || ':memory:';
  if (url !== ':memory:') {
    const fs = await import('node:fs');
    const path = await import('node:path');
    fs.mkdirSync(path.dirname(url), { recursive: true });
  }
  const db = new DatabaseSync(url);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  return {
    dialect: 'sqlite',
    forUpdateSkipLocked: '',
    raw: db,
    async exec(sql) { db.exec(sql); },
    async run(sql, params = []) { return { changes: db.prepare(sql).run(...params).changes }; },
    async get(sql, params = []) { return db.prepare(sql).get(...params); },
    async all(sql, params = []) { return db.prepare(sql).all(...params); },
    // Atomic, all-or-nothing. BEGIN IMMEDIATE takes the write lock up front.
    async transaction(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const r = await fn(txHandle(db));
        db.exec('COMMIT');
        return r;
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      }
    },
    async ping() { db.prepare('SELECT 1').get(); return true; },
    async close() { db.close(); },
  };
}

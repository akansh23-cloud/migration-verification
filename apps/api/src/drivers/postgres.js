// drivers/postgres.js
// The Postgres driver. The store is written once against a tiny driver
// interface; this adapts node-postgres (`pg`) to it. The same builder
// (makePgDriver) is reused by the test suite over an in-process `pglite`, so
// the exact Postgres SQL path — '$n' params, FOR UPDATE SKIP LOCKED claims,
// real transactions — is exercised without a server.
//
// Nothing here touches a verdict, count, or hash; this only stores metadata.
//
// The store uses '?' placeholders for portability with the SQLite driver; we
// rewrite them to Postgres '$1..$n' positionally. None of the store's SQL
// contains a literal '?' inside a string, so a sequential replace is safe.

function rewrite(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

// Normalise a result across pg ({ rows, rowCount }) and pglite
// ({ rows, affectedRows }).
function norm(res) {
  return { rows: res?.rows ?? [], changes: res?.rowCount ?? res?.affectedRows ?? 0 };
}

/**
 * Build a store-facing driver from a minimal low-level client.
 * @param {object} low
 * @param {(sql:string, params?:any[]) => Promise<{rows:any[], rowCount?:number, affectedRows?:number}>} low.query
 * @param {(sql:string) => Promise<any>} low.exec    multi-statement DDL (no params)
 * @param {(run:(q:Function)=>Promise<any>) => Promise<any>} low.transaction
 * @param {() => Promise<void>} [low.close]
 */
export function makePgDriver(low) {
  const txHandle = (q) => ({
    forUpdateSkipLocked: 'FOR UPDATE SKIP LOCKED',
    async run(sql, params = []) { return { changes: norm(await q(rewrite(sql), params)).changes }; },
    async get(sql, params = []) { return norm(await q(rewrite(sql), params)).rows[0]; },
    async all(sql, params = []) { return norm(await q(rewrite(sql), params)).rows; },
  });

  return {
    dialect: 'postgres',
    forUpdateSkipLocked: 'FOR UPDATE SKIP LOCKED',
    async exec(sql) { await low.exec(sql); },
    async run(sql, params = []) { return { changes: norm(await low.query(rewrite(sql), params)).changes }; },
    async get(sql, params = []) { return norm(await low.query(rewrite(sql), params)).rows[0]; },
    async all(sql, params = []) { return norm(await low.query(rewrite(sql), params)).rows; },
    async transaction(fn) { return low.transaction((q) => fn(txHandle(q))); },
    async ping() { await low.query('SELECT 1'); return true; },
    async close() { await low.close?.(); },
  };
}

// Production driver over a node-postgres Pool. `pg` is an optional dependency
// imported only when MAP_DB_DRIVER=postgres, so SQLite-only installs need not
// carry it.
export async function createPostgresDriver(config = {}) {
  let pg;
  try {
    ({ default: pg } = await import('pg'));
  } catch {
    throw new Error(
      "The 'postgres' driver requires the 'pg' package. Install it with `npm install pg` " +
      'or set MAP_DB_DRIVER=sqlite for local development.'
    );
  }
  const { Pool } = pg;
  const pool = new Pool(
    config.connectionString
      ? { connectionString: config.connectionString, ssl: config.ssl, max: config.max }
      : {
          host: config.host, port: config.port, user: config.user,
          password: config.password, database: config.database, ssl: config.ssl, max: config.max,
        }
  );

  const low = {
    query: (sql, params) => pool.query(sql, params),
    exec: (sql) => pool.query(sql), // simple (multi-statement) query, no params
    async transaction(run) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const r = await run((sql, params) => client.query(sql, params));
        await client.query('COMMIT');
        return r;
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
  return makePgDriver(low);
}

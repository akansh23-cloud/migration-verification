// test/helpers/pglite-driver.js
// A store-facing Postgres driver backed by an in-process pglite (real Postgres
// compiled to WASM). This exercises the exact production Postgres code path —
// the '$n' rewrite, FOR UPDATE SKIP LOCKED claims, real transactions, bigint→
// number casts — without needing a Postgres server in CI. pglite is a
// devDependency; the production `pg` driver is never imported by tests.
//
// makePgDriver lives in src/drivers/postgres.js and is shared verbatim with the
// production driver, so a test passing here means the same SQL works on pg. The
// helper also applies SCHEMA_SQL + ensureDefaults so it returns a ready-to-use
// driver, exactly parallel to openDb() for the SQLite/pg drivers.

import { PGlite } from '@electric-sql/pglite';
import { makePgDriver } from '../../src/drivers/postgres.js';
import { SCHEMA_SQL, ensureDefaults } from '../../src/db.js';

export async function createPgliteDriver() {
  const db = new PGlite(); // ephemeral, in-memory
  const low = {
    query: (sql, params) => db.query(sql, params),
    exec: (sql) => db.exec(sql),
    // pglite runs on a single in-process connection; its native transaction
    // gives BEGIN/COMMIT/ROLLBACK semantics with a tx-scoped query function.
    transaction: (run) => db.transaction((tx) => run((sql, params) => tx.query(sql, params))),
    close: () => db.close(),
  };
  const driver = makePgDriver(low);
  await driver.exec(SCHEMA_SQL);
  await ensureDefaults(driver);
  return driver;
}

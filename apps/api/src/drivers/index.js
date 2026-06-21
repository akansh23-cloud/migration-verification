// drivers/index.js
// Pick a metadata driver from config. Both drivers expose the same async
// interface, so the store (store.js) is agnostic to which is in use.

import { createSqliteDriver } from './sqlite.js';
import { createPostgresDriver } from './postgres.js';

export async function createDriver(config = {}) {
  const driver = (config.driver || 'sqlite').toLowerCase();
  if (driver === 'postgres' || driver === 'pg') return createPostgresDriver(config);
  if (driver === 'sqlite') return createSqliteDriver(config);
  throw new Error(`Unknown DB driver: ${config.driver}`);
}

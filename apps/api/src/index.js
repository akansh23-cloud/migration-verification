// index.js — API entry point.
// Opens the metadata DB (SQLite by default, Postgres when configured), builds
// the store + server, and listens. All paths, the port, and the DB driver come
// from config.js (env-overridable, laptop-friendly defaults).

import { openDb } from './db.js';
import { createStore } from './store.js';
import { createServer } from './server.js';
import { DB_CONFIG, PORT, ARTIFACTS_ROOT } from './config.js';

const driver = await openDb(DB_CONFIG);
const store = createStore(driver);
const app = createServer(store);

const server = app.listen(PORT, () => {
  console.log(`Migration Assurance Platform API`);
  console.log(`  listening   http://localhost:${PORT}`);
  console.log(`  health      http://localhost:${PORT}/api/health`);
  console.log(`  metadata db ${DB_CONFIG.driver}${DB_CONFIG.driver === 'sqlite' ? ` (${DB_CONFIG.url})` : ''}`);
  console.log(`  artifacts   ${ARTIFACTS_ROOT}/runs/<runId>/`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(async () => {
      try { await driver.close?.(); } catch { /* ignore */ }
      process.exit(0);
    });
  });
}

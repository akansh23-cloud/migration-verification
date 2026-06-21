// seed.js
// Demo seed: creates one project and one table pair wired to the engine's
// bundled example CSVs (source.csv vs target_broken.csv, keyed on id). After
// seeding, start the API + web app, open the project, run the verification, and
// you'll see a FAIL with findings, an HTML report, and downloadable JSON
// evidence.
//
// Seeds into the default workspace. Idempotent-ish: re-running won't duplicate
// the demo project; it reuses the existing one if present.

import path from 'node:path';
import { openDb } from './src/db.js';
import { createStore, publicProject, publicTablePair } from './src/store.js';
import { DB_CONFIG } from './src/config.js';

const DEMO_PROJECT_NAME = 'Demo Migration';
const DEMO_TABLE_PAIR_NAME = 'Transactions: legacy → warehouse';

// Engine example data, addressed relative to the repo root (DATA_ROOT default).
const EXAMPLES = 'packages/verification-engine/examples';

// Column types mirror the engine's examples/types.json so the aggregate gate
// runs the same checks the CLI demo does.
const COLUMN_TYPES = {
  id: 'NUMBER(10)',
  source_system: 'VARCHAR(20)',
  received_at: 'TIMESTAMP_NTZ',
  amount: 'NUMBER(12,2)',
  score: 'FLOAT',
  payload: 'VARCHAR(16777216)',
};

async function findProjectByName(store, name) {
  return (await store.listProjects()).find((p) => p.name === name) || null;
}
async function findTablePairByName(store, projectId, name) {
  return (await store.listTablePairs(projectId)).find((tp) => tp.name === name) || null;
}

async function main() {
  const driver = await openDb(DB_CONFIG);
  const store = createStore(driver);

  let project = await findProjectByName(store, DEMO_PROJECT_NAME);
  if (project) {
    console.log(`• Reusing existing project "${DEMO_PROJECT_NAME}" (${project.id})`);
  } else {
    project = await store.createProject({
      name: DEMO_PROJECT_NAME,
      description:
        'Sample project proving a transactions table migrated from a legacy system to the warehouse. ' +
        'The target intentionally contains defects so the demo ends in a FAIL.',
    });
    console.log(`✓ Created project "${DEMO_PROJECT_NAME}" (${project.id})`);
  }

  let tablePair = await findTablePairByName(store, project.id, DEMO_TABLE_PAIR_NAME);
  if (tablePair) {
    console.log(`• Reusing existing table pair "${DEMO_TABLE_PAIR_NAME}" (${tablePair.id})`);
  } else {
    tablePair = await store.createTablePair(project.id, {
      name: DEMO_TABLE_PAIR_NAME,
      source: { type: 'csv', path: path.join(EXAMPLES, 'source.csv') },
      target: { type: 'csv', path: path.join(EXAMPLES, 'target_broken.csv') },
      keyColumns: ['id'],
      rules: { columnTypes: COLUMN_TYPES },
    });
    console.log(`✓ Created table pair "${DEMO_TABLE_PAIR_NAME}" (${tablePair.id})`);
  }

  console.log('\nDemo data ready. Next:');
  console.log('  1. Start the platform:   npm run dev   (from repo root)');
  console.log('  2. Open the web app and click into "Demo Migration".');
  console.log('  3. Run the verification — expect FAIL with findings + evidence.');
  console.log('\nOr drive it via the API:');
  console.log(`  curl -XPOST http://localhost:4000/api/table-pairs/${tablePair.id}/runs`);

  // Surface the public (redacted) shapes so it's obvious what the API returns.
  void publicProject(await store.getProject(project.id));
  void publicTablePair(await store.getTablePair(tablePair.id));

  await driver.close?.();
}

await main();

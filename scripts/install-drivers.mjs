// scripts/install-drivers.mjs
// Install one or more OPTIONAL live-warehouse drivers on demand, from the
// explicit profiles declared in the engine package's `driverProfiles`. Every
// driver is lazily imported by its connector, so a plain install never pulls a
// native build; you install a driver only when you actually reconcile against
// that engine. This script is the one place that maps a warehouse name to its
// package(s) + system prerequisites — it reads them, it does not duplicate them.
//
// Usage (from the repo root or the engine package):
//   npm run drivers oracle               # one profile
//   npm run drivers oracle sqlserver     # several
//   npm run drivers all                  # every profile
//   npm run drivers all --dry-run        # print what would install, do nothing
//
// Drivers are added to the engine's optionalDependencies (--save-optional), so
// `npm ci` reinstalls them and a missing one is never fatal.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const enginePkgPath = path.join(root, 'packages', 'verification-engine', 'package.json');
const enginePkg = JSON.parse(readFileSync(enginePkgPath, 'utf8'));
const profiles = enginePkg.driverProfiles || {};
const names = Object.keys(profiles);

const argv = process.argv.slice(2);
const dryRun = argv.includes('--dry-run');
const requested = argv.filter((a) => !a.startsWith('--'));

function usage(msg) {
  if (msg) console.error(`\n${msg}`);
  console.error(`\nInstall optional live-warehouse drivers from their profiles.\n`);
  console.error(`  npm run drivers <profile...>     e.g. npm run drivers oracle`);
  console.error(`  npm run drivers all              install every driver`);
  console.error(`  npm run drivers <profile> --dry-run\n`);
  console.error(`Available profiles:`);
  for (const n of names) {
    const p = profiles[n];
    const sys = p.system ? `  [needs: ${p.system}]` : '';
    console.error(`  ${n.padEnd(11)} ${p.packages.join(', ')}${sys}`);
  }
  console.error('');
}

if (!requested.length) { usage('No profile requested.'); process.exit(2); }

const selected = requested.includes('all') ? names : requested;
const unknown = selected.filter((n) => !profiles[n]);
if (unknown.length) { usage(`Unknown profile(s): ${unknown.join(', ')}`); process.exit(2); }

// Collect the package specs (de-duplicated) and surface any system prerequisites.
const specs = [];
for (const n of selected) {
  for (const spec of profiles[n].packages) if (!specs.includes(spec)) specs.push(spec);
  if (profiles[n].system) {
    console.log(`note: the "${n}" driver also needs: ${profiles[n].system}`);
  }
}

const installArgs = ['install', ...specs, '--save-optional', '-w', '@map/verification-engine'];
console.log(`\n> npm ${installArgs.join(' ')}\n`);
if (dryRun) { console.log('(dry run — nothing installed)'); process.exit(0); }

const res = spawnSync('npm', installArgs, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
process.exit(res.status ?? 0);

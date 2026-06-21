// scripts/dev.mjs
// Dependency-free dev launcher: starts the API and the web dev server together
// and streams both logs with a prefix. Ctrl-C stops both. No "concurrently"
// dependency — just child_process.
//
// The web app is optional: if apps/web hasn't been installed yet, the API still
// comes up so you can drive everything via curl.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const procs = [];
function run(name, cmd, args, cwd, color) {
  const child = spawn(cmd, args, { cwd, env: process.env, shell: process.platform === 'win32' });
  const prefix = `\x1b[${color}m[${name}]\x1b[0m `;
  const pipe = (stream, out) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) out.write(prefix + line + '\n');
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code) => {
    process.stdout.write(prefix + `exited with code ${code}\n`);
    shutdown();
  });
  procs.push(child);
}

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const p of procs) {
    try { p.kill('SIGTERM'); } catch { /* ignore */ }
  }
  setTimeout(() => process.exit(0), 200);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// API (cyan)
run('api', 'npm', ['run', 'dev', '-w', '@map/api'], root, '36');

// Run worker (green) — drains queued runs off the request path.
run('worker', 'npm', ['run', 'worker', '-w', '@map/api'], root, '32');

// Web (magenta) — only if installed.
const webInstalled = existsSync(path.join(root, 'apps', 'web', 'node_modules')) ||
  existsSync(path.join(root, 'node_modules', 'vite'));
if (existsSync(path.join(root, 'apps', 'web', 'package.json')) && webInstalled) {
  run('web', 'npm', ['run', 'dev', '-w', '@map/web'], root, '35');
} else {
  process.stdout.write(
    '\x1b[33m[dev]\x1b[0m apps/web not installed yet — starting API only. ' +
    'Run `npm install` at the repo root to enable the web app.\n'
  );
}

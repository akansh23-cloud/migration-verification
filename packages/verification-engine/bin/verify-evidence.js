#!/usr/bin/env node
// bin/verify-evidence.js
// A STANDALONE, OFFLINE evidence verifier. An auditor runs this on a downloaded
// bundle to confirm — without trusting (or contacting) the service — that the
// evidence wasn't altered. It recomputes the canonical hash with the same
// engine that produced it and verifies the Ed25519 signature.
//
// Usage:
//   verify-evidence <bundleDir>
//   verify-evidence --reconciliation <file> --signature <file> [--pubkey <file|base64|hex>]
//   verify-evidence <bundleDir> --pubkey trusted_pubkey.pem
//   verify-evidence <bundleDir> --pubkeys keyset.json   # verify across key rotation by keyId
//
// Exit code 0 = VALID (untouched, signature good). Non-zero = INVALID/tampered.
// Add --json for machine-readable output.
//
// --pubkeys takes a trusted KEYSET: a JSON object { "<keyId>": "<pubkey>", ... }
// (or a saved `GET /api/signing-key` response, which has a "keys" object). The
// key is selected by the bundle's stamped keyId, so bundles signed by any
// published key — including keys rotated out of active use — still verify; an
// unknown keyId is untrusted.

import fs from 'node:fs';
import path from 'node:path';
import { verifyEvidenceSignature, SIGNATURE_FILE, RECONCILIATION_FILE } from '../src/signature.js';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--reconciliation') args.reconciliation = argv[++i];
    else if (a === '--signature') args.signature = argv[++i];
    else if (a === '--pubkey' || a === '--public-key') args.pubkey = argv[++i];
    else if (a === '--pubkeys' || a === '--keyset' || a === '--public-keys') args.pubkeys = argv[++i];
    else if (a === '-h' || a === '--help') args.help = true;
    else args._.push(a);
  }
  return args;
}

function usage() {
  process.stdout.write(
    'Usage:\n' +
    '  verify-evidence <bundleDir> [--pubkey <file|base64|hex>] [--pubkeys <keyset.json>] [--json]\n' +
    '  verify-evidence --reconciliation <file> --signature <file> [--pubkey ...] [--pubkeys ...] [--json]\n'
  );
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// Accept a trusted public key as a PEM/file path, or a raw base64/hex string.
function loadTrustedKey(spec) {
  if (!spec) return null;
  if (fs.existsSync(spec)) {
    const txt = fs.readFileSync(spec, 'utf8').trim();
    return txt; // PEM or base64 in a file
  }
  // hex -> base64 (so the verifier accepts either encoding of the DER)
  if (/^[0-9a-f]+$/i.test(spec) && spec.length % 2 === 0) {
    return Buffer.from(spec, 'hex').toString('base64');
  }
  return spec; // assume base64 DER
}

// Load a trusted KEYSET from a JSON file: a { keyId -> publicKey } map, or a
// saved `GET /api/signing-key` response (which nests the map under "keys").
// Returns the parsed object (verifyEvidenceSignature normalizes either shape).
function loadTrustedKeyset(spec) {
  if (!spec) return null;
  try { return JSON.parse(fs.readFileSync(spec, 'utf8')); }
  catch (e) { process.stdout.write(`INVALID — cannot read keyset ${spec}: ${e.message}\n`); process.exit(2); }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { usage(); process.exit(0); }

  let reconciliationPath = args.reconciliation;
  let signaturePath = args.signature;
  if (args._.length) {
    const dir = args._[0];
    reconciliationPath = reconciliationPath || path.join(dir, RECONCILIATION_FILE);
    signaturePath = signaturePath || path.join(dir, SIGNATURE_FILE);
  }
  if (!reconciliationPath || !signaturePath) { usage(); process.exit(2); }

  let reconciliation, signature;
  try { reconciliation = readJson(reconciliationPath); }
  catch (e) { fail(args, `Cannot read ${reconciliationPath}: ${e.message}`); }
  try { signature = readJson(signaturePath); }
  catch (e) { fail(args, `Cannot read ${signaturePath}: ${e.message}`); }

  const trustedPublicKey = loadTrustedKey(args.pubkey);
  const trustedKeys = loadTrustedKeyset(args.pubkeys);
  const result = verifyEvidenceSignature({ reconciliation, signature, trustedPublicKey, trustedKeys });

  if (args.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else if (result.ok) {
    const trust = trustedPublicKey
      ? '  trusted key   : matched (pinned)\n'
      : trustedKeys
        ? `  trusted key   : matched (keyset, keyId=${signature.keyId || '?'})\n`
        : '  trusted key   : not pinned (verified internal consistency only)\n';
    process.stdout.write(
      'VALID — evidence is authentic and unaltered.\n' +
      `  evidence hash : ${result.recomputedHash}\n` +
      `  signed by     : ${signature.keyId || '(unknown keyId)'} (${signature.alg})\n` +
      trust
    );
  } else {
    process.stdout.write(
      'INVALID — verification FAILED.\n' +
      `  reason        : ${result.reason}\n` +
      `  recomputed    : ${result.recomputedHash}\n` +
      `  signed hash   : ${result.signedHash}\n` +
      `  checks        : ${JSON.stringify(result.checks)}\n`
    );
  }
  process.exit(result.ok ? 0 : 1);
}

function fail(args, msg) {
  if (args.json) process.stdout.write(JSON.stringify({ ok: false, reason: msg }) + '\n');
  else process.stdout.write(`INVALID — ${msg}\n`);
  process.exit(1);
}

main();

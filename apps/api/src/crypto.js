// crypto.js
// Envelope encryption for connection-profile secrets at rest.
//
//   plaintext --AES-256-GCM(DEK)--> ciphertext   (random per-secret data key)
//   DEK       --AES-256-GCM(KEK)--> wrapped DEK   (KEK = master key)
//
// The master key (KEK) never touches the DB — only wrapped DEKs + ciphertext
// do. Rotating the KEK re-wraps DEKs without re-encrypting payloads. The KEK
// comes from MAP_MASTER_KEY (base64, 32 bytes); on a laptop with none set we
// generate and persist one at <artifacts>/master.key (mode 0600) so the demo
// works. In a real deployment, supply MAP_MASTER_KEY from a secrets manager.
//
// Secrets are decrypted ONLY to open an outbound warehouse connection (in the
// worker). They are NEVER returned by any API response.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ARTIFACTS_ROOT } from './config.js';

const ALGO = 'aes-256-gcm';
const ENVELOPE_VERSION = 'v1';

let cachedKek = null;

// Reset the cached master key (tests set MAP_MASTER_KEY then call this).
export function _resetKeyCache() { cachedKek = null; }

function loadKek() {
  if (cachedKek) return cachedKek;
  const fromEnv = process.env.MAP_MASTER_KEY;
  if (fromEnv) {
    const buf = Buffer.from(fromEnv, 'base64');
    if (buf.length !== 32) throw new Error('MAP_MASTER_KEY must be base64-encoded 32 bytes (AES-256).');
    cachedKek = buf;
    return cachedKek;
  }
  const keyPath = path.join(ARTIFACTS_ROOT, 'master.key');
  if (fs.existsSync(keyPath)) {
    const buf = Buffer.from(fs.readFileSync(keyPath, 'utf8').trim(), 'base64');
    if (buf.length !== 32) throw new Error(`Corrupt master key at ${keyPath}`);
    cachedKek = buf;
    return cachedKek;
  }
  const key = crypto.randomBytes(32);
  fs.mkdirSync(ARTIFACTS_ROOT, { recursive: true });
  fs.writeFileSync(keyPath, key.toString('base64'), { mode: 0o600 });
  cachedKek = key;
  return cachedKek;
}

function gcmEncrypt(key, plaintextBuf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const ct = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
  return { iv, ct, tag: cipher.getAuthTag() };
}
function gcmDecrypt(key, iv, ct, tag) {
  const decipher = crypto.createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}
const b64 = (b) => b.toString('base64');
const unb64 = (s) => Buffer.from(s, 'base64');

// Encrypt a JSON-serialisable value into a compact envelope string.
export function encryptSecret(value) {
  const kek = loadKek();
  const dek = crypto.randomBytes(32);
  const data = gcmEncrypt(dek, Buffer.from(JSON.stringify(value), 'utf8'));
  const wrapped = gcmEncrypt(kek, dek);
  return JSON.stringify({
    v: ENVELOPE_VERSION,
    dek: { iv: b64(wrapped.iv), ct: b64(wrapped.ct), tag: b64(wrapped.tag) },
    data: { iv: b64(data.iv), ct: b64(data.ct), tag: b64(data.tag) },
  });
}

// Decrypt an envelope string back into the original value.
export function decryptSecret(envelopeStr) {
  const kek = loadKek();
  const env = typeof envelopeStr === 'string' ? JSON.parse(envelopeStr) : envelopeStr;
  if (!env || env.v !== ENVELOPE_VERSION) throw new Error('Unsupported secret envelope.');
  const dek = gcmDecrypt(kek, unb64(env.dek.iv), unb64(env.dek.ct), unb64(env.dek.tag));
  const plain = gcmDecrypt(dek, unb64(env.data.iv), unb64(env.data.ct), unb64(env.data.tag));
  return JSON.parse(plain.toString('utf8'));
}

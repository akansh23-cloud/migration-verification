// audit.js
// Helpers for the immutable, tamper-evident audit log. The chain itself lives
// in the store (append + read only); this module owns the cryptographic shape:
// the canonical projection that gets hashed, the genesis link, the per-entry
// hash, and a pure chain verifier the API + tests use to prove integrity.
//
// Tamper-evidence model: entries form a PER-WORKSPACE hash chain. Each entry's
// `hash` = sha256( canonical(entry-without-hash) ), where the canonical form
// INCLUDES `prevHash` (the previous entry's hash). Editing any field of any
// entry, reordering, or deleting an entry changes a downstream hash, so the
// chain no longer validates. There is no key here — integrity is structural,
// independently checkable by anyone who exports the log.

import crypto from 'node:crypto';

// The link before the first entry of every workspace chain.
export const GENESIS_PREV = 'sha256:' + '0'.repeat(64);

// Canonical action vocabulary (security- + verdict-relevant events).
export const AUDIT_ACTIONS = Object.freeze({
  RUN_TRIGGERED: 'run.triggered',
  EVIDENCE_EXPORTED: 'evidence.exported',
  CUTOVER_APPROVED: 'cutover.approved',
  CUTOVER_REJECTED: 'cutover.rejected',
  CUTOVER_SIGNED_OFF: 'cutover.signed_off',
  CONNECTION_PROFILE_CREATED: 'connection_profile.created',
  MEMBER_ADDED: 'member.added',
  MEMBER_REMOVED: 'member.removed',
  API_KEY_CREATED: 'api_key.created',
  API_KEY_REVOKED: 'api_key.revoked',
  SCIM_USER_PROVISIONED: 'scim.user.provisioned',
  SCIM_USER_DEPROVISIONED: 'scim.user.deprovisioned',
  CONTROL_MAPPED: 'control.mapped',
  CONTROL_UNMAPPED: 'control.unmapped',
  COMPLIANCE_EXPORTED: 'compliance.exported',
  SCHEDULE_CREATED: 'schedule.created',
  SCHEDULE_UPDATED: 'schedule.updated',
  SCHEDULE_ENABLED: 'schedule.enabled',
  SCHEDULE_DISABLED: 'schedule.disabled',
  SCHEDULE_TRIGGERED: 'schedule.triggered',
  SUBSCRIPTION_CREATED: 'subscription.created',
  SUBSCRIPTION_UPDATED: 'subscription.updated',
  SUBSCRIPTION_DELETED: 'subscription.deleted',
  OUTBOUND_REVEAL_CHANGED: 'outbound.reveal_changed',
  WEBHOOK_DELIVERED: 'webhook.delivered',
  WEBHOOK_FAILED: 'webhook.failed',
});

// Deterministic JSON: sort object keys recursively so the digest is stable
// regardless of insertion order. (Small + self-contained so the audit log does
// not couple to engine internals.)
export function stableStringify(value) {
  return JSON.stringify(sortKeys(value));
}
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortKeys(v[k]);
    return out;
  }
  return v;
}

// The exact fields that are bound into an entry's hash. `metadata` is included
// as already-serialised JSON text (the column value) so the hash matches what
// is stored byte-for-byte.
export function canonicalEntry(e) {
  return {
    workspaceId: e.workspaceId,
    seq: e.seq,
    actorType: e.actorType,
    actorId: e.actorId ?? null,
    actorSubject: e.actorSubject ?? null,
    action: e.action,
    targetType: e.targetType ?? null,
    targetId: e.targetId ?? null,
    metadata: e.metadataJson ?? null,
    createdAt: e.createdAt,
    prevHash: e.prevHash,
  };
}

export function computeEntryHash(e) {
  return 'sha256:' + crypto.createHash('sha256').update(stableStringify(canonicalEntry(e)), 'utf8').digest('hex');
}

/**
 * Verify a workspace's chain. `entries` must be in ascending seq order and use
 * the DB column names (snake_case) OR the canonical names — we read both.
 * @returns {{ ok:boolean, length:number, brokenAt:(number|null), reason:(string|null), head:(string|null) }}
 */
export function verifyChain(entries) {
  let prev = GENESIS_PREV;
  let expectedSeq = 1;
  for (const row of entries) {
    const e = normaliseRow(row);
    if (e.seq !== expectedSeq) {
      return { ok: false, length: entries.length, brokenAt: e.seq, reason: `sequence gap: expected ${expectedSeq}, saw ${e.seq}`, head: null };
    }
    if (e.prevHash !== prev) {
      return { ok: false, length: entries.length, brokenAt: e.seq, reason: `broken link at seq ${e.seq} (prev_hash does not match prior entry)`, head: null };
    }
    const recomputed = computeEntryHash(e);
    if (recomputed !== e.hash) {
      return { ok: false, length: entries.length, brokenAt: e.seq, reason: `tampered entry at seq ${e.seq} (hash mismatch)`, head: null };
    }
    prev = e.hash;
    expectedSeq += 1;
  }
  return { ok: true, length: entries.length, brokenAt: null, reason: null, head: entries.length ? prev : null };
}

function normaliseRow(row) {
  return {
    workspaceId: row.workspaceId ?? row.workspace_id,
    seq: row.seq,
    actorType: row.actorType ?? row.actor_type,
    actorId: row.actorId ?? row.actor_id ?? null,
    actorSubject: row.actorSubject ?? row.actor_subject ?? null,
    action: row.action,
    targetType: row.targetType ?? row.target_type ?? null,
    targetId: row.targetId ?? row.target_id ?? null,
    metadataJson: row.metadataJson ?? row.metadata_json ?? null,
    createdAt: row.createdAt ?? row.created_at,
    prevHash: row.prevHash ?? row.prev_hash,
    hash: row.hash,
  };
}

// Resolve the acting principal from a request. With auth on, req.principal is
// the signed-in user OR a scoped API key; otherwise the action is attributed to
// the open-mode 'system' actor (still recorded -- open mode is auditable too).
export function actorFromReq(req) {
  const u = req?.principal?.user;
  if (u) return { actorType: 'user', actorId: u.id, actorSubject: u.subject };
  const k = req?.principal?.apiKey;
  if (k) return { actorType: 'api_key', actorId: k.id, actorSubject: 'apikey:' + (k.prefix || k.name) };
  return { actorType: 'system', actorId: null, actorSubject: 'system' };
}

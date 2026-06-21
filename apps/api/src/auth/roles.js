// auth/roles.js
// The RBAC vocabulary: the five workspace roles and the exact permissions each
// one grants. This is the single source of truth for authorization — the API
// layer asks `can(role, action)` and nothing else decides access.
//
//   owner    — full control of the workspace, including managing members and
//              identity. The role that can grant/revoke other roles.
//   admin    — manage the workspace's data and members, but not delete the
//              workspace itself or transfer ownership.
//   engineer — do the work: create projects, table pairs, connection profiles,
//              and trigger runs. Cannot manage members.
//   auditor  — READ-ONLY plus evidence verification: read every artifact and
//              independently re-verify an evidence bundle's hash. Cannot create
//              or run anything. This is the compliance seat.
//   viewer   — read-only of the metadata (projects, pairs, runs, findings).
//              Cannot download raw evidence, verify it, or change anything.
//
// Permissions are coarse action strings the routes reference. Keeping them
// explicit (rather than deriving from HTTP verbs) means a route's required
// permission is legible at the call site and a role's surface is auditable here.

export const ROLES = Object.freeze(['owner', 'admin', 'engineer', 'auditor', 'viewer']);

// Ranking is used ONLY for comparisons like "who may assign this role" (you may
// not grant a role at or above your own unless you are the owner). It is NOT a
// substitute for the permission matrix: auditor outranks viewer yet they have
// different, not strictly nested, abilities (auditor can verify evidence; a
// hypothetical higher non-owner cannot manage owners). Access is always decided
// by `can()`, never by rank.
export const ROLE_RANK = Object.freeze({
  owner: 4, admin: 3, engineer: 2, auditor: 1, viewer: 0,
});

// Every permission the system understands. A typo in a route would otherwise
// silently grant nothing (fail-closed) — but listing them lets tests assert the
// matrix is complete.
export const PERMISSIONS = Object.freeze([
  // metadata reads
  'project:read',
  'tablePair:read',
  'run:read',
  'finding:read',
  'connectionProfile:read',
  // evidence
  'evidence:read',     // download reconciliation.json / open report.html / signature.json
  'evidence:verify',   // independently recompute + confirm the evidence hash
  // writes / actions
  'project:create',
  'tablePair:create',
  'connectionProfile:create',
  'run:create',
  'cutover:approve',   // approve/reject a cutover decision on a run (audited)
  // audit (read-only compliance surface)
  'audit:read',        // query + verify the workspace audit trail
  'audit:export',      // download the full audit chain for offline verification
  // regulatory controls + compliance pack
  'control:read',      // read a migration's control-framework mappings
  'control:manage',    // map/unmap a migration to named controls (SOX/Basel/RBI/SEBI/GDPR)
  'compliance:export', // export a per-migration compliance pack
  // run scheduling (the automation foundation)
  'schedule:read',     // read a table pair's run schedules
  'schedule:manage',   // create / update / enable / disable run schedules
  // outbound event bus (webhooks + the outbound redaction policy)
  'subscription:read', // read webhook subscriptions, the delivery log, outbound settings
  'subscription:manage', // create/update/delete subscriptions; toggle the reveal-exemplars opt-in
  // automation + directory provisioning
  'apikey:manage',     // create / list / revoke scoped API keys
  'scim:manage',       // SCIM 2.0 directory provisioning (users + role groups)
  // administration (workspace membership + identity)
  'member:read',
  'member:manage',
  'workspace:manage',
]);

const READ_METADATA = [
  'project:read', 'tablePair:read', 'run:read', 'finding:read', 'connectionProfile:read',
  'control:read', 'schedule:read', 'subscription:read',
];

const ENGINEER_WRITES = [
  'project:create', 'tablePair:create', 'connectionProfile:create', 'run:create',
  'schedule:manage',
];

// The matrix. Each role maps to the exact set of permissions it holds.
// Higher roles are defined as supersets explicitly (rather than by inheritance)
// so the full surface of each role is visible in one place.
const VIEWER = [...READ_METADATA];

const AUDITOR = [
  ...READ_METADATA,
  'evidence:read',
  'evidence:verify',
  'audit:read',
  'audit:export',
  'compliance:export',
];

const ENGINEER = [
  ...READ_METADATA,
  'evidence:read',
  ...ENGINEER_WRITES,
  'control:manage',
];

const ADMIN = [
  ...READ_METADATA,
  'evidence:read',
  'evidence:verify',
  ...ENGINEER_WRITES,
  'cutover:approve',
  'audit:read',
  'audit:export',
  'control:manage',
  'compliance:export',
  'subscription:manage',
  'apikey:manage',
  'scim:manage',
  'member:read',
  'member:manage',
];

const OWNER = [
  ...ADMIN,
  'workspace:manage',
];

export const ROLE_PERMISSIONS = Object.freeze({
  owner: Object.freeze([...new Set(OWNER)]),
  admin: Object.freeze([...new Set(ADMIN)]),
  engineer: Object.freeze([...new Set(ENGINEER)]),
  auditor: Object.freeze([...new Set(AUDITOR)]),
  viewer: Object.freeze([...new Set(VIEWER)]),
});

export function isRole(role) {
  return ROLES.includes(role);
}

// The authorization predicate. Fail-closed: an unknown role or unknown action
// grants nothing.
export function can(role, action) {
  const perms = ROLE_PERMISSIONS[role];
  if (!perms) return false;
  return perms.includes(action);
}

// May a principal with `actorRole` assign `targetRole` to someone? Owners may
// assign any role (including another owner). Admins may assign roles strictly
// below their own (engineer/auditor/viewer) but never owner or admin. Anyone
// else may not manage members at all.
export function canAssignRole(actorRole, targetRole) {
  if (!isRole(actorRole) || !isRole(targetRole)) return false;
  if (actorRole === 'owner') return true;
  if (actorRole === 'admin') return ROLE_RANK[targetRole] < ROLE_RANK.admin;
  return false;
}

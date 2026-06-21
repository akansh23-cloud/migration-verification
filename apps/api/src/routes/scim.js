// routes/scim.js
// SCIM 2.0 directory provisioning. An IdP (Okta/Azure AD/...) pushes user
// lifecycle here so workspace memberships are managed from the directory instead
// of by hand. A SCIM "User" maps to a membership in THIS workspace; a SCIM
// "Group" maps to one of the five roles, so group membership in the IdP drives
// role assignment. Provisioning/deprovisioning is idempotent and reconciles
// against the existing `memberships` table, and every change is audited.
//
// Auth: every route requires `scim:manage`. The intended caller is a scoped API
// key (which already names its workspace, so the standard SCIM client — which
// sends only a Bearer token — needs no extra header); an owner/admin user
// session works too (with X-Workspace-Id). None of this is in the verification
// path; it only manages who may access the workspace.

import { Router } from 'express';
import { asyncHandler } from './_helpers.js';
import { actorFromReq, AUDIT_ACTIONS } from '../audit.js';
import { ROLES, isRole } from '../auth/roles.js';

const SCIM_CT = 'application/scim+json';
const USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
const GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const LIST_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error';
const PATCHOP_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

const DEFAULT_ROLE = 'viewer';

function scimErr(res, status, detail, scimType) {
  return res.status(status).type(SCIM_CT).send(JSON.stringify({
    schemas: [ERROR_SCHEMA], status: String(status), detail, ...(scimType ? { scimType } : {}),
  }));
}
function sendScim(res, status, body) {
  return res.status(status).type(SCIM_CT).send(JSON.stringify(body, null, 2));
}

function scimUser(user, role, baseUrl) {
  return {
    schemas: [USER_SCHEMA],
    id: user.id,
    userName: user.subject,
    displayName: user.name || user.subject,
    name: user.name ? { formatted: user.name } : undefined,
    emails: user.email ? [{ value: user.email, primary: true }] : [],
    active: !!role,
    roles: role ? [{ value: role, primary: true }] : [],
    meta: { resourceType: 'User', location: `${baseUrl}/Users/${user.id}` },
  };
}
function scimGroup(role, memberRows, baseUrl) {
  return {
    schemas: [GROUP_SCHEMA],
    id: `role_${role}`,
    displayName: role,
    members: memberRows.map((m) => ({ value: m.user_id, display: m.user_subject ?? undefined })),
    meta: { resourceType: 'Group', location: `${baseUrl}/Groups/role_${role}` },
  };
}

// Pull a usable role out of a SCIM resource's `roles` array (first valid one).
function roleFromScim(body) {
  const roles = Array.isArray(body?.roles) ? body.roles : [];
  for (const r of roles) {
    const v = typeof r === 'string' ? r : r?.value;
    if (isRole(v)) return v;
  }
  return null;
}
function emailFromScim(body) {
  const emails = Array.isArray(body?.emails) ? body.emails : [];
  const primary = emails.find((e) => e?.primary) || emails[0];
  return (primary && (primary.value || primary)) || null;
}
function nameFromScim(body) {
  return body?.displayName || body?.name?.formatted ||
    [body?.name?.givenName, body?.name?.familyName].filter(Boolean).join(' ') || null;
}

export function scimRouter({ guard } = {}) {
  const router = Router();
  const allow = guard || (() => (req, res, next) => next());
  const base = (req) => `${req.protocol}://${req.get('host')}/api/scim/v2`;

  // ---------------- Users ----------------

  // GET /scim/v2/Users  — list members of this workspace (supports
  // ?filter=userName eq "x" and ?startIndex= &count=).
  router.get('/scim/v2/Users', allow('scim:manage'), asyncHandler(async (req, res) => {
    let rows = await req.store.listMembershipsForWorkspace(req.workspace.id);
    const filter = (req.query.filter || '').toString();
    const m = /userName\s+eq\s+"(.+)"/i.exec(filter);
    if (m) rows = rows.filter((r) => r.user_subject === m[1]);

    const startIndex = Math.max(1, Number(req.query.startIndex) || 1);
    const count = req.query.count != null ? Math.max(0, Number(req.query.count)) : rows.length;
    const page = rows.slice(startIndex - 1, startIndex - 1 + count);
    return sendScim(res, 200, {
      schemas: [LIST_SCHEMA],
      totalResults: rows.length,
      startIndex,
      itemsPerPage: page.length,
      Resources: page.map((r) => scimUser(
        { id: r.user_id, subject: r.user_subject, email: r.user_email, name: r.user_name }, r.role, base(req)
      )),
    });
  }));

  // POST /scim/v2/Users  — provision (idempotent: reconciles the membership).
  router.post('/scim/v2/Users', allow('scim:manage'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const userName = (body.userName || '').toString().trim();
    if (!userName) return scimErr(res, 400, 'userName is required.', 'invalidValue');
    const role = roleFromScim(body) || DEFAULT_ROLE;

    const user = await req.store.upsertUserBySubject({
      subject: userName, email: emailFromScim(body), name: nameFromScim(body),
    });
    const existingRole = await req.store.getMembershipRole(user.id, req.workspace.id);
    await req.store.upsertMembership({ userId: user.id, workspaceId: req.workspace.id, role });
    await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.SCIM_USER_PROVISIONED,
      targetType: 'user', targetId: user.id,
      metadata: { userName, role, via: 'scim' },
    });
    const fresh = await req.store.getUser(user.id);
    return sendScim(res, existingRole ? 200 : 201, scimUser(fresh, role, base(req)));
  }));

  // GET /scim/v2/Users/:id
  router.get('/scim/v2/Users/:id', allow('scim:manage'), asyncHandler(async (req, res) => {
    const user = await req.store.getUser(req.params.id);
    const role = user ? await req.store.getMembershipRole(user.id, req.workspace.id) : null;
    if (!user || !role) return scimErr(res, 404, `User not found: ${req.params.id}`);
    return sendScim(res, 200, scimUser(user, role, base(req)));
  }));

  // PUT /scim/v2/Users/:id  — replace (role + active).
  router.put('/scim/v2/Users/:id', allow('scim:manage'), asyncHandler(async (req, res) => {
    const user = await req.store.getUser(req.params.id);
    const currentRole = user ? await req.store.getMembershipRole(user.id, req.workspace.id) : null;
    if (!user || !currentRole) return scimErr(res, 404, `User not found: ${req.params.id}`);
    const body = req.body || {};
    const active = body.active !== false; // default active
    await req.store.upsertUserBySubject({ subject: user.subject, email: emailFromScim(body), name: nameFromScim(body) });

    if (!active) {
      const err = await guardedRemove(req, user, currentRole);
      if (err) return scimErr(res, err.status, err.detail);
      return sendScim(res, 200, scimUser(await req.store.getUser(user.id), null, base(req)));
    }
    const role = roleFromScim(body) || currentRole;
    await req.store.upsertMembership({ userId: user.id, workspaceId: req.workspace.id, role });
    await req.store.appendAuditEntry({
      ...actorFromReq(req), action: AUDIT_ACTIONS.SCIM_USER_PROVISIONED,
      targetType: 'user', targetId: user.id, metadata: { userName: user.subject, role, via: 'scim' },
    });
    return sendScim(res, 200, scimUser(await req.store.getUser(user.id), role, base(req)));
  }));

  // PATCH /scim/v2/Users/:id  — the common deprovision path is { op:'replace',
  // path:'active', value:false }; role changes via path:'roles' are also handled.
  router.patch('/scim/v2/Users/:id', allow('scim:manage'), asyncHandler(async (req, res) => {
    const user = await req.store.getUser(req.params.id);
    const currentRole = user ? await req.store.getMembershipRole(user.id, req.workspace.id) : null;
    if (!user || !currentRole) return scimErr(res, 404, `User not found: ${req.params.id}`);
    const ops = Array.isArray(req.body?.Operations) ? req.body.Operations : [];

    let role = currentRole;
    let active = true;
    for (const op of ops) {
      const path = (op.path || '').toLowerCase();
      const opName = (op.op || '').toLowerCase();
      if (path === 'active' || (op.value && typeof op.value === 'object' && 'active' in op.value)) {
        const v = path === 'active' ? op.value : op.value.active;
        active = !(v === false || v === 'false');
      }
      if (path === 'roles' || (op.value && typeof op.value === 'object' && 'roles' in op.value)) {
        const candidate = path === 'roles'
          ? (isRole(op.value) ? op.value : roleFromScim({ roles: [].concat(op.value) }))
          : roleFromScim(op.value);
        if (candidate) role = candidate;
      }
      void opName;
    }

    if (!active) {
      const err = await guardedRemove(req, user, currentRole);
      if (err) return scimErr(res, err.status, err.detail);
      return sendScim(res, 200, scimUser(await req.store.getUser(user.id), null, base(req)));
    }
    if (role !== currentRole) {
      await req.store.upsertMembership({ userId: user.id, workspaceId: req.workspace.id, role });
      await req.store.appendAuditEntry({
        ...actorFromReq(req), action: AUDIT_ACTIONS.SCIM_USER_PROVISIONED,
        targetType: 'user', targetId: user.id, metadata: { userName: user.subject, role, via: 'scim' },
      });
    }
    return sendScim(res, 200, scimUser(await req.store.getUser(user.id), role, base(req)));
  }));

  // DELETE /scim/v2/Users/:id  — deprovision (remove the membership).
  router.delete('/scim/v2/Users/:id', allow('scim:manage'), asyncHandler(async (req, res) => {
    const user = await req.store.getUser(req.params.id);
    const role = user ? await req.store.getMembershipRole(user.id, req.workspace.id) : null;
    if (!user || !role) return scimErr(res, 404, `User not found: ${req.params.id}`);
    const err = await guardedRemove(req, user, role);
    if (err) return scimErr(res, err.status, err.detail);
    return res.status(204).type(SCIM_CT).send('');
  }));

  // ---------------- Groups (the five roles) ----------------

  router.get('/scim/v2/Groups', allow('scim:manage'), asyncHandler(async (req, res) => {
    const rows = await req.store.listMembershipsForWorkspace(req.workspace.id);
    const byRole = (role) => rows.filter((r) => r.role === role);
    return sendScim(res, 200, {
      schemas: [LIST_SCHEMA],
      totalResults: ROLES.length,
      startIndex: 1,
      itemsPerPage: ROLES.length,
      Resources: ROLES.map((role) => scimGroup(role, byRole(role), base(req))),
    });
  }));

  router.get('/scim/v2/Groups/:id', allow('scim:manage'), asyncHandler(async (req, res) => {
    const role = (req.params.id || '').replace(/^role_/, '');
    if (!isRole(role)) return scimErr(res, 404, `Group not found: ${req.params.id}`);
    const rows = await req.store.listMembershipsForWorkspace(req.workspace.id);
    return sendScim(res, 200, scimGroup(role, rows.filter((r) => r.role === role), base(req)));
  }));

  // PATCH /scim/v2/Groups/:id  — add/remove members => assign/revoke that role.
  router.patch('/scim/v2/Groups/:id', allow('scim:manage'), asyncHandler(async (req, res) => {
    const role = (req.params.id || '').replace(/^role_/, '');
    if (!isRole(role)) return scimErr(res, 404, `Group not found: ${req.params.id}`);
    const ops = Array.isArray(req.body?.Operations) ? req.body.Operations : [];

    for (const op of ops) {
      const opName = (op.op || '').toLowerCase();
      const members = [].concat(op.value || []).map((v) => (typeof v === 'string' ? v : v?.value)).filter(Boolean);
      for (const userId of members) {
        const user = await req.store.getUser(userId);
        if (!user) return scimErr(res, 400, `No such user: ${userId}`, 'invalidValue');
        if (opName === 'add' || opName === 'replace') {
          await req.store.upsertMembership({ userId, workspaceId: req.workspace.id, role });
          await req.store.appendAuditEntry({
            ...actorFromReq(req), action: AUDIT_ACTIONS.SCIM_USER_PROVISIONED,
            targetType: 'user', targetId: userId, metadata: { userName: user.subject, role, via: 'scim-group' },
          });
        } else if (opName === 'remove') {
          const currentRole = await req.store.getMembershipRole(userId, req.workspace.id);
          if (currentRole) {
            const err = await guardedRemove(req, user, currentRole, 'scim-group');
            if (err) return scimErr(res, err.status, err.detail);
          }
        }
      }
    }
    const rows = await req.store.listMembershipsForWorkspace(req.workspace.id);
    return sendScim(res, 200, scimGroup(role, rows.filter((r) => r.role === role), base(req)));
  }));

  // Remove a membership, refusing to strand a workspace without an owner.
  async function guardedRemove(req, user, role, via = 'scim') {
    if (role === 'owner' && (await req.store.countWorkspaceOwners(req.workspace.id)) <= 1) {
      return { status: 409, detail: 'Cannot remove the last owner of a workspace.' };
    }
    await req.store.removeMembership(user.id, req.workspace.id);
    await req.store.appendAuditEntry({
      ...actorFromReq(req), action: AUDIT_ACTIONS.SCIM_USER_DEPROVISIONED,
      targetType: 'user', targetId: user.id, metadata: { userName: user.subject, role, via },
    });
    return null;
  }

  return router;
}

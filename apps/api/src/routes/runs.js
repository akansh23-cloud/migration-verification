// routes/runs.js
// The heart of the product: trigger a verification, then read back its result,
// findings, and evidence artifacts.
//
// A run is enqueued here (status 'pending') and executed by the worker
// (worker.js) off the request path; POST returns 202 immediately. Clients poll
// GET /api/runs/:id for the pending -> running -> completed/failed transitions.
// The engine and evidence bundle are unchanged — only the execution path moved.
//
// Evidence endpoints stream the on-disk artifacts the engine wrote. The verdict,
// counts, and hashes in those files are authoritative — this layer never edits
// them. All reads/writes go through req.store, the workspace-isolated handle.
//
// RBAC: each route is gated by a permission via `guard(...)` (no-op when auth is
// off). The split matters for the auditor seat — auditors read everything and
// can VERIFY evidence, but cannot create or run; viewers read metadata but not
// raw evidence.

import { Router } from 'express';
import { publicRun, publicFinding, publicAuditEntry } from '../store.js';
import { ENGINES } from '@map/shared';
import { evidenceHash, verifyEvidenceSignature, SIGNATURE_FILE } from '@map/verification-engine';
import { readArtifactBytes } from '../evidence-store.js';
import { asyncHandler, httpError } from './_helpers.js';
import { actorFromReq, AUDIT_ACTIONS } from '../audit.js';
import { evaluateCutoverGate, normalizeSignoffRoles } from '../cutover.js';

const ENGINE_IDS = new Set(ENGINES.map((e) => e.id));

export function runsRouter({ guard, requiredSignoffs = [] } = {}) {
  const router = Router();
  const allow = guard || (() => (req, res, next) => next());
  // Sign-off roles this workspace's cutover gate requires before "approved".
  const required = normalizeSignoffRoles(requiredSignoffs);

  // POST /api/table-pairs/:tablePairId/runs  — enqueue a run (202 + pending)
  router.post('/table-pairs/:tablePairId/runs', allow('run:create'), asyncHandler(async (req, res) => {
    const tablePair = await req.store.getTablePair(req.params.tablePairId);
    if (!tablePair) throw httpError(404, `Table pair not found: ${req.params.tablePairId}`);

    // Optional engine override, validated now for fast feedback and persisted
    // on the run so the worker uses it: { "engine": "in-memory" | "streaming" }
    const engine = req.body?.engine;
    if (engine != null && !ENGINE_IDS.has(String(engine))) {
      throw httpError(400, `Unknown engine "${engine}"`, { supported: [...ENGINE_IDS] });
    }

    // Create the run in 'pending' and return immediately; the worker claims it
    // off the request path. Poll GET /api/runs/:id for the verdict.
    const run = await req.store.createRun({
      projectId: tablePair.project_id,
      tablePairId: tablePair.id,
      engine: engine ? String(engine) : null,
    });

    // Audit: who triggered which run, against which connection(s). Recorded as
    // part of the action (append is fail-closed — we do not silently run
    // unaudited). Capture connection-profile ids referenced by the table pair.
    const src = parseConfig(tablePair.source_config_json);
    const tgt = parseConfig(tablePair.target_config_json);
    const connections = [src?.connectionProfileId, tgt?.connectionProfileId].filter(Boolean);
    await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.RUN_TRIGGERED,
      targetType: 'run',
      targetId: run.id,
      metadata: {
        tablePairId: tablePair.id,
        sourceType: src?.type ?? null,
        targetType: tgt?.type ?? null,
        connectionProfileIds: connections,
        engine: engine ? String(engine) : null,
      },
    });

    res.status(202).json(publicRun(run));
  }));

  // GET /api/projects/:projectId/runs  — run history for a project
  router.get('/projects/:projectId/runs', allow('run:read'), asyncHandler(async (req, res) => {
    const project = await req.store.getProject(req.params.projectId);
    if (!project) throw httpError(404, `Project not found: ${req.params.projectId}`);
    res.json((await req.store.listRuns(project.id)).map((r) => publicRun(r)));
  }));

  // GET /api/runs/:id  — one run
  router.get('/runs/:id', allow('run:read'), asyncHandler(async (req, res) => {
    const run = await req.store.getRun(req.params.id);
    if (!run) throw httpError(404, `Run not found: ${req.params.id}`);
    res.json(publicRun(run));
  }));

  // GET /api/runs/:id/findings  — persisted findings (representative sample)
  router.get('/runs/:id/findings', allow('finding:read'), asyncHandler(async (req, res) => {
    const run = await req.store.getRun(req.params.id);
    if (!run) throw httpError(404, `Run not found: ${req.params.id}`);
    res.json((await req.store.listFindings(run.id)).map(publicFinding));
  }));

  // GET /api/runs/:id/evidence  — download the canonical reconciliation.json
  router.get('/runs/:id/evidence', allow('evidence:read'), asyncHandler(async (req, res) => {
    const run = await req.store.getRun(req.params.id);
    if (!run) throw httpError(404, `Run not found: ${req.params.id}`);
    if (!run.evidence_json_path) throw httpError(404, 'Evidence JSON is not available for this run.');
    let bytes;
    try { bytes = await readArtifactBytes(run.evidence_json_path); }
    catch { throw httpError(404, 'Evidence JSON could not be read for this run.'); }
    await recordExport(req, run.id, 'reconciliation.json');
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="reconciliation-${run.id}.json"`);
    res.send(bytes);
  }));

  // GET /api/runs/:id/report  — the self-contained HTML report (inline)
  router.get('/runs/:id/report', allow('evidence:read'), asyncHandler(async (req, res) => {
    const run = await req.store.getRun(req.params.id);
    if (!run) throw httpError(404, `Run not found: ${req.params.id}`);
    if (!run.report_html_path) throw httpError(404, 'HTML report is not available for this run.');
    let bytes;
    try { bytes = await readArtifactBytes(run.report_html_path); }
    catch { throw httpError(404, 'HTML report could not be read for this run.'); }
    await recordExport(req, run.id, 'report.html');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(bytes);
  }));

  // GET /api/runs/:id/signature  — the Ed25519 signature.json for offline verify
  router.get('/runs/:id/signature', allow('evidence:read'), asyncHandler(async (req, res) => {
    const run = await req.store.getRun(req.params.id);
    if (!run) throw httpError(404, `Run not found: ${req.params.id}`);
    if (!run.signature_json_path) throw httpError(404, 'No signature is available for this run.');
    let bytes;
    try { bytes = await readArtifactBytes(run.signature_json_path); }
    catch { throw httpError(404, 'Signature could not be read for this run.'); }
    await recordExport(req, run.id, SIGNATURE_FILE);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="signature-${run.id}.json"`);
    res.send(bytes);
  }));

  // GET /api/runs/:id/verify  — independently re-verify the evidence bundle.
  // The auditor seat. Two layers, both server-side and model-free:
  //   1) recompute the canonical evidence hash from the stored reconciliation.json
  //      with the ENGINE's own deterministic function (detects content tampering);
  //   2) verify the Ed25519 SIGNATURE over that hash with the bundle's public key
  //      (the same check the offline verify-evidence CLI performs), so the result
  //      is authentic, not just internally consistent.
  // The response only REPORTS the checks; it never rewrites the stored hash,
  // verdict, or evidence. For a zero-trust check against a pinned key, an auditor
  // still uses the offline CLI with a key obtained out-of-band.
  router.get('/runs/:id/verify', allow('evidence:verify'), asyncHandler(async (req, res) => {
    const run = await req.store.getRun(req.params.id);
    if (!run) throw httpError(404, `Run not found: ${req.params.id}`);
    if (!run.evidence_json_path) throw httpError(404, 'Evidence JSON is not available for this run.');
    if (!run.evidence_hash) throw httpError(409, 'This run has no recorded evidence hash to verify against.');

    let reconciliation;
    try {
      const bytes = await readArtifactBytes(run.evidence_json_path);
      reconciliation = JSON.parse(bytes.toString('utf8'));
    } catch {
      throw httpError(404, 'Evidence JSON could not be read for this run.');
    }

    // Load the detached signature, if the bundle carries one.
    let signature = null;
    if (run.signature_json_path) {
      try {
        const sigBytes = await readArtifactBytes(run.signature_json_path);
        signature = JSON.parse(sigBytes.toString('utf8'));
      } catch {
        signature = null; // treated as "no signature" below
      }
    }

    const recomputed = evidenceHash(reconciliation); // engine's canonical fingerprint
    const recorded = run.evidence_hash;
    const matchesRecorded = recomputed === recorded;

    // Full signature verification (hash match + Ed25519 over the signed hash).
    const sig = verifyEvidenceSignature({ reconciliation, signature });

    // "verified" requires BOTH the recompute matching what the run recorded AND
    // a valid signature over that evidence. (A bundle with no signature.json is
    // not verified, even if the hash still matches.)
    const verified = matchesRecorded && sig.ok;

    res.status(verified ? 200 : 409).json({
      runId: run.id,
      verified,
      recordedEvidenceHash: recorded,
      recomputedEvidenceHash: recomputed,
      matchesRecorded,
      signature: {
        present: sig.checks.hasSignature,
        hashMatches: sig.checks.hashMatches,
        valid: sig.checks.signatureValid,
        alg: signature?.alg ?? null,
        keyId: signature?.keyId ?? null,
        publicKey: signature?.publicKey ?? null,
        signedAt: signature?.signedAt ?? null,
      },
      reason: verified ? null : (sig.reason || (matchesRecorded ? null : 'Recomputed hash does not match the recorded hash.')),
      verdict: run.verdict ?? null,
      engineVersion: run.engine_version ?? null,
      checkedAt: new Date().toISOString(),
    });
  }));

  // ---- cutover approval workflow (the go/no-go system-of-record) ----------
  // A cutover is the migration go/no-go. It is gated: it cannot be marked
  // "approved" until the run's verdict permits it (PASS, or WARN with an
  // explicit override + reason; FAIL/ERROR/pending can never be approved) AND
  // every required sign-off has been collected. Sign-offs, approvals, and
  // rejections are all written to the immutable audit log — the gate's state is
  // reconstructed from that trail, so the audit log IS the record of go/no-go.
  // None of this ever alters the run's verdict or evidence.

  // POST /api/runs/:id/cutover/signoffs  { role, note? }
  // Record one sign-off (an approver attesting in some capacity, e.g.
  // "data-owner"). Collected sign-offs accumulate on the run's audit trail.
  router.post('/runs/:id/cutover/signoffs', allow('cutover:approve'), asyncHandler(async (req, res) => {
    const run = await req.store.getRun(req.params.id);
    if (!run) throw httpError(404, `Run not found: ${req.params.id}`);
    const role = String(req.body?.role || '').trim();
    if (!role) throw httpError(400, 'A "role" is required for a sign-off (e.g. "data-owner").');
    const note = req.body?.note != null ? String(req.body.note).slice(0, 1000) : null;
    const entry = await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.CUTOVER_SIGNED_OFF,
      targetType: 'run', targetId: run.id,
      metadata: { role, verdict: run.verdict ?? null, note },
    });
    const collected = await readSignoffRoles(req.store, run.id);
    const missing = required.filter((r) => !collected.includes(r));
    res.status(201).json({
      runId: run.id, role,
      requiredSignoffs: required, collectedSignoffs: collected, missingSignoffs: missing,
      auditEntry: publicAuditEntry(entry),
    });
  }));

  // GET /api/runs/:id/cutover — the current go/no-go state (read-only): the
  // latest recorded decision, the sign-offs collected vs required, and whether
  // the gate would currently let an approval through.
  router.get('/runs/:id/cutover', allow('run:read'), asyncHandler(async (req, res) => {
    const run = await req.store.getRun(req.params.id);
    if (!run) throw httpError(404, `Run not found: ${req.params.id}`);
    const collected = await readSignoffRoles(req.store, run.id);
    const gate = evaluateCutoverGate({ verdict: run.verdict, collectedSignoffs: collected, requiredSignoffs: required });
    const decisions = (await req.store.listAuditEntries({ targetType: 'run', targetId: run.id, order: 'desc', limit: 1000 }))
      .map(publicAuditEntry);
    const latest = decisions.find((e) => e.action === AUDIT_ACTIONS.CUTOVER_APPROVED || e.action === AUDIT_ACTIONS.CUTOVER_REJECTED) || null;
    res.json({
      runId: run.id,
      verdict: run.verdict ?? null,
      decision: latest ? (latest.action === AUDIT_ACTIONS.CUTOVER_APPROVED ? 'approved' : 'rejected') : null,
      decidedAt: latest?.createdAt ?? null,
      decidedBy: latest?.actor?.subject ?? null,
      requiredSignoffs: gate.requiredSignoffs,
      collectedSignoffs: gate.collectedSignoffs,
      missingSignoffs: gate.missingSignoffs,
      verdictEligible: gate.verdictEligible,
      overrideRequired: gate.overrideRequired,
      eligibleToApprove: gate.ok, // true only if no override is needed and sign-offs are complete
    });
  }));

  // POST /api/runs/:id/cutover  — record a cutover decision on a run.
  // body: { decision: 'approved'|'rejected', note?, override?, overrideReason? }
  // "approved" is gated (see above); a blocked approval is a 409 that names the
  // unmet conditions and writes NOTHING — the trail only ever records a real go.
  // "rejected" (a no-go) is always allowed and audited.
  router.post('/runs/:id/cutover', allow('cutover:approve'), asyncHandler(async (req, res) => {
    const run = await req.store.getRun(req.params.id);
    if (!run) throw httpError(404, `Run not found: ${req.params.id}`);
    const decision = String(req.body?.decision || '').toLowerCase();
    if (decision !== 'approved' && decision !== 'rejected') {
      throw httpError(400, '"decision" must be "approved" or "rejected".');
    }
    const note = req.body?.note != null ? String(req.body.note).slice(0, 1000) : null;

    if (decision === 'rejected') {
      const entry = await req.store.appendAuditEntry({
        ...actorFromReq(req),
        action: AUDIT_ACTIONS.CUTOVER_REJECTED,
        targetType: 'run', targetId: run.id,
        metadata: { decision, verdict: run.verdict ?? null, evidenceHash: run.evidence_hash ?? null, note },
      });
      return res.status(201).json({ runId: run.id, decision, auditEntry: publicAuditEntry(entry) });
    }

    // decision === 'approved' — enforce the gate.
    const override = req.body?.override === true;
    const overrideReason = req.body?.overrideReason != null ? String(req.body.overrideReason).slice(0, 1000) : null;
    const collected = await readSignoffRoles(req.store, run.id);
    const gate = evaluateCutoverGate({ verdict: run.verdict, override, overrideReason, collectedSignoffs: collected, requiredSignoffs: required });
    if (!gate.ok) {
      throw httpError(409, 'Cutover approval is blocked by the gate.', {
        verdict: gate.verdict,
        verdictEligible: gate.verdictEligible,
        overrideRequired: gate.overrideRequired,
        requiredSignoffs: gate.requiredSignoffs,
        collectedSignoffs: gate.collectedSignoffs,
        missingSignoffs: gate.missingSignoffs,
        reasons: gate.reasons,
      });
    }
    const entry = await req.store.appendAuditEntry({
      ...actorFromReq(req),
      action: AUDIT_ACTIONS.CUTOVER_APPROVED,
      targetType: 'run', targetId: run.id,
      metadata: {
        decision, verdict: run.verdict ?? null, evidenceHash: run.evidence_hash ?? null, note,
        signoffs: gate.collectedSignoffs,
        requiredSignoffs: gate.requiredSignoffs,
        override: gate.overrideApplied ? true : undefined,
        overrideReason: gate.overrideApplied ? overrideReason : undefined,
      },
    });
    res.status(201).json({
      runId: run.id, decision,
      gate: { verdict: gate.verdict, signoffs: gate.collectedSignoffs, requiredSignoffs: gate.requiredSignoffs, override: gate.overrideApplied },
      auditEntry: publicAuditEntry(entry),
    });
  }));

  return router;
}

// The set of sign-off roles collected on a run, read back from the immutable
// audit trail (the system-of-record). Normalised + deduped for gate comparison.
async function readSignoffRoles(store, runId) {
  const entries = await store.listAuditEntries({
    action: AUDIT_ACTIONS.CUTOVER_SIGNED_OFF, targetType: 'run', targetId: runId, order: 'asc', limit: 1000,
  });
  const roles = entries.map((row) => publicAuditEntry(row)?.metadata?.role).filter(Boolean);
  return normalizeSignoffRoles(roles);
}

// Parse a stored descriptor config without throwing (best-effort for audit).
function parseConfig(json) {
  try { return JSON.parse(json); } catch { return null; }
}

// Record an evidence export (download/view) on the audit trail. Fail-closed:
// recording is part of serving the artifact.
async function recordExport(req, runId, artifact) {
  await req.store.appendAuditEntry({
    ...actorFromReq(req),
    action: AUDIT_ACTIONS.EVIDENCE_EXPORTED,
    targetType: 'run',
    targetId: runId,
    metadata: { artifact },
  });
}

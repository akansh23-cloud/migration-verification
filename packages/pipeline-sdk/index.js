// @map/pipeline-sdk
// A dependency-light client for driving Migration Assurance Platform
// verifications from a pipeline (CI step, Airflow operator, dbt hook, Databricks
// task). It does ONE job: trigger a run, await its deterministic verdict, fetch
// or verify the signed evidence, and decide a go/no-go. It is a thin wrapper
// over the MAP HTTP API — it NEVER forks the engine or computes a verdict,
// count, hash, or evidence object. Every number it reports (verdict,
// evidenceHash, row counts) is read authoritatively from the server, exactly as
// the deterministic engine produced it.
//
// Transport: Node's global fetch (Node >= 18) — no external dependency. Offline
// verification (verifyEvidenceOffline) lazily imports the engine's PUBLIC
// signature-verification surface (verifyEvidenceSignature, the same function the
// offline verify-evidence CLI uses), so a zero-trust check reuses F1 rather than
// re-implementing any crypto. If the engine package is absent, the rest of the
// SDK still works.
//
// Auth: pass `token` (a session bearer token or a scoped API key) and, for a
// user/session token, `workspaceId` (the X-Workspace-Id). A workspace-bound API
// key needs no workspaceId. When the server runs in open mode (no auth), only
// workspaceId is used (or the default workspace when omitted).

import { evaluateGate, normalizeFailOn, FAIL_ON } from './src/policy.js';

export { evaluateGate, normalizeFailOn, FAIL_ON } from './src/policy.js';

const TERMINAL = new Set(['completed', 'failed']);

// A typed error so callers (and the CLI) can distinguish operational failures
// (network/auth/timeout) from a gate decision.
export class MapApiError extends Error {
  constructor(message, { status = null, code = null, body = null } = {}) {
    super(message);
    this.name = 'MapApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new MapApiError('aborted', { code: 'ABORTED' }));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new MapApiError('aborted', { code: 'ABORTED' })); }, { once: true });
  });

/**
 * Create a MAP pipeline client.
 * @param {object} opts
 * @param {string} opts.baseUrl        MAP API base, e.g. "https://map.example.com" (no trailing /api)
 * @param {string} [opts.token]        bearer token or scoped API key
 * @param {string} [opts.workspaceId]  X-Workspace-Id (needed for session tokens; not for API keys)
 * @param {Function} [opts.fetch]      fetch implementation (default: globalThis.fetch)
 */
export function createClient({ baseUrl, token = null, workspaceId = null, fetch: fetchImpl } = {}) {
  if (!baseUrl) throw new MapApiError('createClient: baseUrl is required', { code: 'BAD_CONFIG' });
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new MapApiError('No fetch available. Use Node >= 18 or pass opts.fetch.', { code: 'NO_FETCH' });
  }
  const root = String(baseUrl).replace(/\/+$/, '');

  function headers(extra = {}) {
    const h = { ...extra };
    if (token) h['Authorization'] = `Bearer ${token}`;
    if (workspaceId) h['X-Workspace-Id'] = workspaceId;
    return h;
  }

  // Core request. Returns { status, headers, body, text }. Non-2xx THROWS a
  // MapApiError carrying the server's error payload (so a 401/403/404 is an
  // operational failure, not a silent pass).
  async function request(method, path, { body, raw = false, accept = 'application/json' } = {}) {
    const reqHeaders = headers({ Accept: accept });
    let payload;
    if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    let res;
    try {
      res = await doFetch(root + path, { method, headers: reqHeaders, body: payload });
    } catch (e) {
      throw new MapApiError(`network error calling ${method} ${path}: ${e?.message || e}`, { code: 'NETWORK' });
    }
    const text = await res.text();
    let parsed = null;
    if (!raw && text) { try { parsed = JSON.parse(text); } catch { /* non-JSON */ } }
    if (res.status < 200 || res.status >= 300) {
      const msg = parsed?.error || `HTTP ${res.status} for ${method} ${path}`;
      throw new MapApiError(msg, { status: res.status, code: 'HTTP', body: parsed ?? text });
    }
    return { status: res.status, headers: res.headers, body: parsed, text };
  }

  const api = {
    baseUrl: root,
    request,

    /**
     * Trigger a verification for a table pair. Pass an idempotencyKey so a
     * retried task is exactly-once: the same key returns the EXISTING run rather
     * than enqueueing a duplicate.
     * @returns {Promise<{ run:object, status:number, deduplicated:boolean }>}
     */
    async triggerRun({ tablePairId, idempotencyKey = null, engine = null } = {}) {
      if (!tablePairId) throw new MapApiError('triggerRun: tablePairId is required', { code: 'BAD_ARGS' });
      const extra = {};
      if (idempotencyKey) extra['Idempotency-Key'] = String(idempotencyKey);
      const reqHeaders = headers({ Accept: 'application/json', ...extra });
      const body = engine ? { engine } : {};
      reqHeaders['Content-Type'] = 'application/json';
      let res;
      try {
        res = await doFetch(`${root}/api/table-pairs/${encodeURIComponent(tablePairId)}/runs`, {
          method: 'POST', headers: reqHeaders, body: JSON.stringify(body),
        });
      } catch (e) {
        throw new MapApiError(`network error triggering run: ${e?.message || e}`, { code: 'NETWORK' });
      }
      const text = await res.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch { /* */ }
      if (res.status < 200 || res.status >= 300) {
        throw new MapApiError(parsed?.error || `HTTP ${res.status} triggering run`, { status: res.status, code: 'HTTP', body: parsed ?? text });
      }
      // A 200 (vs 202) or the explicit replay header means the server returned an
      // existing run for this idempotency key.
      const deduplicated = res.status === 200 || res.headers.get('idempotent-replayed') === 'true';
      return { run: parsed, status: res.status, deduplicated };
    },

    /** Fetch one run (status + authoritative verdict/evidenceHash/counts). */
    async getRun(runId) {
      if (!runId) throw new MapApiError('getRun: runId is required', { code: 'BAD_ARGS' });
      return (await request('GET', `/api/runs/${encodeURIComponent(runId)}`)).body;
    },

    /**
     * Poll a run until it reaches a terminal state (completed/failed) or the
     * timeout elapses. Throws MapApiError(code:'TIMEOUT') if still running.
     */
    async awaitRun(runId, { timeoutMs = 600000, intervalMs = 2000, signal } = {}) {
      const deadline = Date.now() + Math.max(0, timeoutMs);
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const run = await api.getRun(runId);
        if (run && TERMINAL.has(run.status)) return run;
        if (Date.now() >= deadline) {
          throw new MapApiError(`timed out after ${timeoutMs}ms waiting for run ${runId} (status: ${run?.status ?? 'unknown'})`, {
            code: 'TIMEOUT', body: run,
          });
        }
        await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())) || intervalMs, signal);
      }
    },

    /** Download the canonical reconciliation.json (the evidence object). */
    async getEvidence(runId) {
      return (await request('GET', `/api/runs/${encodeURIComponent(runId)}/evidence`)).body;
    },

    /** Download the detached Ed25519 signature.json, or null if absent. */
    async getSignature(runId) {
      try {
        return (await request('GET', `/api/runs/${encodeURIComponent(runId)}/signature`)).body;
      } catch (e) {
        if (e instanceof MapApiError && e.status === 404) return null;
        throw e;
      }
    },

    /** The published signing keyset: { activeKeyId, alg, keys: { keyId: pubKey } }. */
    async getSigningKeys() {
      return (await request('GET', '/api/signing-key')).body;
    },

    /**
     * Server-side re-verification of the evidence bundle: the API recomputes the
     * canonical hash with the engine's own function and verifies the Ed25519
     * signature. Returns the verify report (verified, hashes, signature, ...).
     * A non-2xx (e.g. 409 tampered) is returned as the body, not thrown.
     */
    async verify(runId) {
      const reqHeaders = headers({ Accept: 'application/json' });
      let res;
      try {
        res = await doFetch(`${root}/api/runs/${encodeURIComponent(runId)}/verify`, { method: 'GET', headers: reqHeaders });
      } catch (e) {
        throw new MapApiError(`network error verifying run: ${e?.message || e}`, { code: 'NETWORK' });
      }
      const text = await res.text();
      let parsed = null; try { parsed = JSON.parse(text); } catch { /* */ }
      // 200 verified / 409 not-verified both carry a structured body; only treat
      // auth/other failures as errors.
      if (res.status !== 200 && res.status !== 409) {
        throw new MapApiError(parsed?.error || `HTTP ${res.status} verifying run`, { status: res.status, code: 'HTTP', body: parsed ?? text });
      }
      return parsed;
    },

    /**
     * ZERO-TRUST offline verification: fetch the evidence + signature + published
     * keyset, then verify locally using the ENGINE's public surface from F1
     * (verifyEvidenceSignature) — no recompute is trusted from the server. This
     * is the strongest check the SDK offers. Requires @map/verification-engine
     * (optional dependency); throws code:'NO_ENGINE' if it is not installed.
     */
    async verifyEvidenceOffline(runId, { trustedKeys = null, trustedPublicKey = null } = {}) {
      let engineMod;
      try {
        engineMod = await import('@map/verification-engine');
      } catch {
        throw new MapApiError('offline verification needs @map/verification-engine (optional dependency). Use verify() for the server-side check, or install the engine.', { code: 'NO_ENGINE' });
      }
      const { verifyEvidenceSignature } = engineMod;
      const reconciliation = await api.getEvidence(runId);
      const signature = await api.getSignature(runId);
      const keyset = trustedKeys ?? (await api.getSigningKeys());
      return verifyEvidenceSignature({ reconciliation, signature, trustedKeys: keyset, trustedPublicKey });
    },

    /**
     * High-level pipeline entry point: trigger (idempotently) -> optionally await
     * the terminal verdict -> optionally verify the evidence -> evaluate the gate.
     * The CLI is a thin wrapper over this.
     *
     * @returns {Promise<{
     *   run:object, runId:string, deduplicated:boolean, waited:boolean,
     *   verdict:(string|null), evidenceHash:(string|null),
     *   gate:{pass:boolean,failOn:string,verdict:(string|null),reason:string},
     *   verify:(object|null)
     * }>}
     */
    async runAndGate({
      tablePairId, idempotencyKey = null, engine = null,
      failOn = 'fail', wait = true, timeoutMs = 600000, intervalMs = 2000,
      verify = false, verifyOffline = false, signal,
    } = {}) {
      normalizeFailOn(failOn); // validate early
      const triggered = await api.triggerRun({ tablePairId, idempotencyKey, engine });
      let run = triggered.run;
      let waited = false;
      if (wait) {
        run = await api.awaitRun(run.id, { timeoutMs, intervalMs, signal });
        waited = true;
      }
      const verdict = run?.verdict ?? null;
      const evidenceHash = run?.evidenceHash ?? null;

      let verifyResult = null;
      if ((verify || verifyOffline) && waited && run?.status === 'completed') {
        verifyResult = verifyOffline ? await api.verifyEvidenceOffline(run.id) : await api.verify(run.id);
      }

      const gate = evaluateGate(verdict, failOn);
      return { run, runId: run?.id, deduplicated: triggered.deduplicated, waited, verdict, evidenceHash, gate, verify: verifyResult };
    },
  };

  return api;
}

export default { createClient, evaluateGate, normalizeFailOn, FAIL_ON, MapApiError };

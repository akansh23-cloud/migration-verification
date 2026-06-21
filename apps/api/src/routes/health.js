// routes/health.js
// Liveness + a quick DB ping. Surfaces the engine version so a deploy can be
// verified end-to-end (the same version travels into every evidence manifest).

import { Router } from 'express';
import { ENGINE_VERSION } from '@map/verification-engine';
import { asyncHandler } from './_helpers.js';

export function healthRouter(store) {
  const router = Router();

  router.get('/health', asyncHandler(async (_req, res) => {
    let db = 'ok';
    try {
      await store.ping();
    } catch {
      db = 'error';
    }
    res.json({
      status: db === 'ok' ? 'ok' : 'degraded',
      engineVersion: ENGINE_VERSION,
      db,
      time: new Date().toISOString(),
    });
  }));

  return router;
}

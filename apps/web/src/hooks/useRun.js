// hooks/useRun.js — load a run and keep it fresh while it's still working.
// A run is enqueued (pending) and executed off the request path by the worker
// (pending -> running -> completed/failed). The UI must reflect that without a
// manual refresh, so this hook re-fetches on an interval while the run is not
// terminal and stops the moment it completes or fails.
import { useEffect, useRef, useState } from 'react';
import { RUN_STATUS } from '@map/shared';
import { api } from '../api.js';

const TERMINAL = new Set([RUN_STATUS.COMPLETED, RUN_STATUS.FAILED]);
export const isTerminal = (run) => !!run && TERMINAL.has(run.status);

/**
 * @param {string} runId
 * @param {object} [opts]
 * @param {number} [opts.intervalMs]  poll cadence while non-terminal (default 1500)
 * @returns {{ run, error, polling, refetch }}
 */
export function useRun(runId, { intervalMs = 1500 } = {}) {
  const [run, setRun] = useState(null);
  const [error, setError] = useState(null);
  const [polling, setPolling] = useState(false);
  const timer = useRef(null);

  useEffect(() => {
    let alive = true;
    setRun(null);
    setError(null);
    setPolling(false);

    const clear = () => { if (timer.current) { clearTimeout(timer.current); timer.current = null; } };

    const tick = async () => {
      try {
        const next = await api.getRun(runId);
        if (!alive) return;
        setRun(next);
        setError(null);
        if (isTerminal(next)) {
          setPolling(false);
          clear();
        } else {
          setPolling(true);
          timer.current = setTimeout(tick, intervalMs);
        }
      } catch (e) {
        if (!alive) return;
        // Transient errors shouldn't kill polling for a still-running run; surface
        // the error but keep trying. (The first load with no run shows the error.)
        setError(e);
        if (run && !isTerminal(run)) {
          timer.current = setTimeout(tick, intervalMs);
        } else {
          setPolling(false);
        }
      }
    };

    tick();
    return () => { alive = false; clear(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId, intervalMs]);

  const refetch = () => { api.getRun(runId).then(setRun, setError); };
  return { run, error, polling, refetch };
}

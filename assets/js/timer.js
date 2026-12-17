/**
 * Server-clock-anchored countdown timer for active exam attempts.
 * Fires threshold warnings at 10, 5, and 1 minute remaining and triggers expiry at 0.
 */
import { getClockOffset } from "./state.js";

const WARNING_MINUTES = [10, 5, 1];

/**
 * @param {{
 *   startedAtMs: number,
 *   durationSeconds: number,
 *   onTick: (snap: { remainingSec: number, elapsedSec: number, level: 'ok'|'warn'|'danger' }) => void,
 *   onWarning?: (minutesRemaining: number) => void,
 *   onExpire: () => void,
 *   intervalMs?: number,
 * }} opts
 */
export function createExamTimer({
  startedAtMs,
  durationSeconds,
  onTick,
  onWarning,
  onExpire,
  intervalMs = 250,
}) {
  let handle = null;
  let expired = false;
  let lastRenderedSec = -1;
  const warned = new Set();

  const endAtMs = startedAtMs + Math.max(0, durationSeconds) * 1000;

  const compute = () => {
    const now = Date.now() + getClockOffset();
    const remainingMs = endAtMs - now;
    const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));
    const elapsedSec = Math.max(0, Math.floor((now - startedAtMs) / 1000));
    const level = remainingSec <= 300 ? "danger" : remainingSec <= 600 ? "warn" : "ok";
    return { remainingSec, elapsedSec, level };
  };

  // Avoid re-announcing warning thresholds that already passed before resuming.
  const seedInitialWarnings = (remainingSec) => {
    for (const mins of WARNING_MINUTES) {
      if (remainingSec < mins * 60 - 5) {
        warned.add(mins);
      }
    }
  };

  const stop = () => {
    if (handle !== null) {
      clearInterval(handle);
      handle = null;
    }
  };

  const tick = (force = false) => {
    const snap = compute();
    if (force || snap.remainingSec !== lastRenderedSec) {
      lastRenderedSec = snap.remainingSec;
      onTick(snap);
      if (onWarning && snap.remainingSec > 0) {
        for (const mins of WARNING_MINUTES) {
          if (!warned.has(mins) && snap.remainingSec <= mins * 60) {
            warned.add(mins);
            onWarning(mins);
          }
        }
      }
    }
    if (snap.remainingSec <= 0 && !expired) {
      expired = true;
      stop();
      onExpire();
    }
  };

  const start = () => {
    stop();
    const initial = compute();
    seedInitialWarnings(initial.remainingSec);
    tick(true);
    if (!expired) {
      handle = setInterval(() => tick(false), intervalMs);
    }
  };

  return { start, stop, getSnapshot: compute };
}

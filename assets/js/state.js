/**
 * Lightweight session-scoped cache and auth clock offset helpers
 * to keep Firestore read usage low on the free tier.
 */

const memoryCache = new Map();
const CLOCK_OFFSET_KEY = "jud_clock_offset_ms";

/**
 * Returns a cached value if still within ttlMs.
 * @param {string} key
 * @param {number} [ttlMs=60000]
 */
export function cacheGet(key, ttlMs = 60000) {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > ttlMs) {
    memoryCache.delete(key);
    return null;
  }
  return entry.value;
}

/**
 * Stores a value in the in-memory cache.
 * @param {string} key
 * @param {any} value
 */
export function cacheSet(key, value) {
  memoryCache.set(key, { value, at: Date.now() });
}

/** @param {string} [prefix] */
export function cacheClear(prefix = "") {
  if (!prefix) {
    memoryCache.clear();
    return;
  }
  for (const key of memoryCache.keys()) {
    if (key.startsWith(prefix)) memoryCache.delete(key);
  }
}

/** @returns {number} Estimated (serverNow - Date.now()) in milliseconds. */
export function getClockOffset() {
  try {
    const raw = sessionStorage.getItem(CLOCK_OFFSET_KEY);
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

/** @param {number} offsetMs */
export function setClockOffset(offsetMs) {
  if (!Number.isFinite(offsetMs)) return;
  try {
    sessionStorage.setItem(CLOCK_OFFSET_KEY, String(Math.round(offsetMs)));
  } catch {
    // ignore storage errors
  }
}

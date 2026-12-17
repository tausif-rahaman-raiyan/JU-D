/**
 * Lightweight in-memory + sessionStorage cache and auth clock offset helpers
 * to eliminate redundant Firestore reads across multi-page navigation.
 */

const memoryCache = new Map();
const SESSION_PREFIX = "jud_sc_";
const CLOCK_OFFSET_KEY = "jud_clock_offset_ms";
const AUTH_HINT_KEY = "jud_auth_hint";
const AUTH_HINT_TTL_MS = 30 * 60 * 1000;

/**
 * Returns a cached value from memory if still within ttlMs.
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

/**
 * Returns a cached JSON-serializable value from memory or sessionStorage if within ttlMs.
 * Survives full page navigation between HTML pages within the same browser tab.
 * @param {string} key
 * @param {number} [ttlMs=60000]
 */
export function sessionCacheGet(key, ttlMs = 60000) {
  const mem = cacheGet(key, ttlMs);
  if (mem !== null) return mem;
  try {
    const raw = sessionStorage.getItem(SESSION_PREFIX + key);
    if (!raw) return null;
    const entry = JSON.parse(raw);
    if (!entry || typeof entry.at !== "number" || Date.now() - entry.at > ttlMs) {
      sessionStorage.removeItem(SESSION_PREFIX + key);
      return null;
    }
    memoryCache.set(key, entry);
    return entry.value;
  } catch {
    return null;
  }
}

/**
 * Stores a JSON-serializable value in both memory and sessionStorage.
 * @param {string} key
 * @param {any} value
 */
export function sessionCacheSet(key, value) {
  const entry = { value, at: Date.now() };
  memoryCache.set(key, entry);
  try {
    sessionStorage.setItem(SESSION_PREFIX + key, JSON.stringify(entry));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

/** @param {string} [prefix] */
export function sessionCacheClear(prefix = "") {
  try {
    const target = SESSION_PREFIX + prefix;
    const keys = [];
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const k = sessionStorage.key(i);
      if (
        k &&
        (k.startsWith(target) ||
          (!prefix && (k === AUTH_HINT_KEY || k.startsWith("jud_login_touch_") || k.startsWith("jud_exam_q_"))))
      ) {
        keys.push(k);
      }
    }
    keys.forEach((k) => sessionStorage.removeItem(k));
  } catch {
    // Ignore storage access errors
  }
}

/** @param {string} [prefix] */
export function cacheClear(prefix = "") {
  if (!prefix) {
    memoryCache.clear();
  } else {
    for (const key of memoryCache.keys()) {
      if (key.startsWith(prefix)) memoryCache.delete(key);
    }
  }
  sessionCacheClear(prefix);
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

/**
 * Reads the tab-scoped display-only auth hint written after real Firebase Auth verification.
 * Never used to authorize admin pages or Firestore reads — always re-verified by onAuthStateChanged.
 * @returns {{ uid: string, email: string, displayName: string, photoURL: string|null, isAdmin: boolean, emailVerified: boolean, at: number } | null}
 */
export function getAuthHint() {
  try {
    const raw = sessionStorage.getItem(AUTH_HINT_KEY);
    if (!raw) return null;
    const h = JSON.parse(raw);
    if (
      !h ||
      typeof h.uid !== "string" ||
      !h.uid ||
      typeof h.email !== "string" ||
      h.emailVerified !== true ||
      typeof h.at !== "number" ||
      Date.now() - h.at > AUTH_HINT_TTL_MS
    ) {
      sessionStorage.removeItem(AUTH_HINT_KEY);
      return null;
    }
    return h;
  } catch {
    return null;
  }
}

/**
 * Saves a lightweight tab-scoped session hint after real verified sign-in.
 * @param {any} user
 * @param {boolean} isAdmin
 */
export function setAuthHint(user, isAdmin) {
  if (!user || !user.uid || user.emailVerified !== true) return;
  try {
    sessionStorage.setItem(
      AUTH_HINT_KEY,
      JSON.stringify({
        uid: user.uid,
        email: user.email || "",
        displayName: user.displayName || "",
        photoURL: user.photoURL || null,
        isAdmin: Boolean(isAdmin),
        emailVerified: true,
        at: Date.now(),
      })
    );
  } catch {
    // ignore storage errors
  }
}

/** Clears the tab-scoped session hint. */
export function clearAuthHint() {
  try {
    sessionStorage.removeItem(AUTH_HINT_KEY);
  } catch {
    // ignore storage errors
  }
}

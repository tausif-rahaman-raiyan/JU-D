/**
 * Pure utility functions: constants, integer milli-mark/GPA math, safe DOM helpers,
 * URL/CSV sanitization, formatting, and error translation.
 */

export const SUBJECTS = Object.freeze([
  "Botany",
  "Zoology",
  "Chem 1st",
  "Chem 2nd",
  "IQ",
  "Bengali",
  "English",
  "Previous year question",
]);

export const OPTION_KEYS = Object.freeze(["A", "B", "C", "D"]);
export const ID_PATTERN = /^[a-zA-Z0-9_\-]+$/;
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const REPO_PATH_PATTERN = /^data\/exams\/[a-zA-Z0-9_\-]+\.json$/;
export const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;

export const LIMITS = Object.freeze({
  MAX_ID: 128,
  MAX_NAME: 120,
  MAX_EMAIL: 254,
  MAX_URL: 500,
  MAX_TITLE: 200,
  MAX_DESC: 1000,
  MAX_SUBJECT: 80,
  MAX_QUESTION: 4000,
  MAX_OPTION: 1000,
  MAX_EXPLANATION: 4000,
  MAX_QUESTIONS: 500,
  MAX_INSTRUCTIONS: 20,
  MAX_INSTRUCTION_LEN: 400,
  MAX_TIME_SPENT: 86400,
  MAX_GPA_MILLI: 10000,
  DEFAULT_DURATION_MIN: 50,
  DEFAULT_PRESET_QUESTIONS: 80,
  DEFAULT_MARKS_PER_Q_MILLI: 1125, // 1.125
  DEFAULT_NEG_MARK_MILLI: 200,     // 0.20
  SUBMIT_GRACE_SEC: 60,
});

/** @param {string} id */
export const $ = (id) => document.getElementById(id);

/**
 * Converts a decimal mark value into integer milli-marks to eliminate float drift.
 * @param {number|string} value
 * @returns {number}
 */
export function toMilli(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1000);
}

/**
 * Converts integer milli-marks back to a number for JSON display/export.
 * @param {number} milli
 * @returns {number}
 */
export function fromMilli(milli) {
  const n = Number(milli);
  if (!Number.isFinite(n)) return 0;
  return n / 1000;
}

/**
 * Formats integer milli-marks cleanly (up to 3 decimals, trimming unnecessary trailing zeros,
 * with a minimum number of decimal places when desired).
 * @param {number} milli
 * @param {number} [minDecimals=0]
 * @returns {string}
 */
export function formatMilli(milli, minDecimals = 0) {
  const val = fromMilli(milli);
  const fixed = val.toFixed(3);
  let [intPart, decPart] = fixed.split(".");
  while (decPart.length > minDecimals && decPart.endsWith("0")) {
    decPart = decPart.slice(0, -1);
  }
  return decPart.length ? `${intPart}.${decPart}` : intPart;
}

/**
 * Computes GPA marks strictly with integer arithmetic:
 * gpaMarks = SSC * 0.75 + HSC * 1.25 (max 3.75 + 6.25 = 10.00), rounded to 2 decimals.
 * @param {number|string} sscRaw
 * @param {number|string} hscRaw
 */
export function calculateGpaMarks(sscRaw, hscRaw) {
  const sscNum = Number(sscRaw);
  const hscNum = Number(hscRaw);
  if (!Number.isFinite(sscNum) || !Number.isFinite(hscNum)) return null;
  if (sscNum < 0 || sscNum > 5 || hscNum < 0 || hscNum > 5) return null;

  const sscCents = Math.round(sscNum * 100);
  const hscCents = Math.round(hscNum * 100);
  const rawTenThousandths = sscCents * 75 + hscCents * 125; // max 100000
  const gpaMarksCents = Math.round(rawTenThousandths / 100); // max 1000

  return {
    ssc: sscCents / 100,
    hsc: hscCents / 100,
    gpaMarks: gpaMarksCents / 100,
    gpaMarksMilli: gpaMarksCents * 10,
  };
}

/**
 * Validates that a string is a GPA number with 0..5 range and at most 2 decimals.
 * @param {string} raw
 */
export function isValidGpaInput(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || !/^\d(\.\d{1,2})?$/.test(trimmed)) return false;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 && n <= 5;
}

/**
 * Checks whether a user profile has a valid structured GPA object.
 * @param {any} profile
 */
export function hasValidGpa(profile) {
  const g = profile?.gpa;
  return Boolean(
    g &&
      typeof g === "object" &&
      typeof g.ssc === "number" &&
      typeof g.hsc === "number" &&
      typeof g.gpaMarks === "number" &&
      typeof g.gpaMarksMilli === "number"
  );
}

/**
 * Normalizes a Firestore exam document's milli-mark values safely.
 * @param {any} exam
 */
export function getExamMarks(exam) {
  const totalQuestions = Math.max(0, Number(exam?.totalQuestions || 0));
  const marksPerQuestionMilli = Number.isInteger(exam?.marksPerQuestionMilli)
    ? exam.marksPerQuestionMilli
    : toMilli(exam?.marksPerQuestion ?? 1.125);
  const negativeMarkingMilli = Number.isInteger(exam?.negativeMarkingMilli)
    ? exam.negativeMarkingMilli
    : toMilli(exam?.negativeMarking ?? 0.20);
  const totalMarksMilli = Number.isInteger(exam?.totalMarksMilli)
    ? exam.totalMarksMilli
    : totalQuestions * marksPerQuestionMilli;
  return {
    totalQuestions,
    marksPerQuestionMilli,
    negativeMarkingMilli,
    totalMarksMilli,
    maxTotalMilli: totalMarksMilli + LIMITS.MAX_GPA_MILLI,
  };
}

/**
 * Extracts a Firestore Timestamp or Date or ms number into epoch milliseconds.
 * @param {any} ts
 */
export function toMillis(ts) {
  if (!ts) return 0;
  if (typeof ts === "number") return Number.isFinite(ts) ? ts : 0;
  if (typeof ts.toMillis === "function") return ts.toMillis();
  if (typeof ts.seconds === "number") return ts.seconds * 1000 + Math.floor((ts.nanoseconds || 0) / 1e6);
  if (ts instanceof Date) return ts.getTime();
  const parsed = Date.parse(String(ts));
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Checks if an exam is within its optional startAt/endAt window.
 * @param {any} exam
 * @param {number} [nowMs=Date.now()]
 * @returns {{ open: boolean, state: 'open'|'upcoming'|'ended', label: string }}
 */
export function getExamWindowState(exam, nowMs = Date.now()) {
  const startMs = toMillis(exam?.startAt);
  const endMs = toMillis(exam?.endAt);
  if (startMs && nowMs < startMs) {
    return { open: false, state: "upcoming", label: `Opens ${formatDateTime(startMs)}` };
  }
  if (endMs && nowMs > endMs) {
    return { open: false, state: "ended", label: `Closed ${formatDateTime(endMs)}` };
  }
  if (endMs) {
    return { open: true, state: "open", label: `Closes ${formatDateTime(endMs)}` };
  }
  return { open: true, state: "open", label: "" };
}

/** @param {string|null|undefined} id */
export function isValidDocId(id) {
  return typeof id === "string" && id.length >= 1 && id.length <= LIMITS.MAX_ID && ID_PATTERN.test(id);
}

/**
 * Validates that a dynamic URL uses strictly http: or https: (blocks javascript:, data:, etc.).
 * @param {string|null|undefined} raw
 */
export function sanitizeHttpUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > LIMITS.MAX_URL) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol === "https:" || u.protocol === "http:") {
      const normalized = u.toString();
      if (normalized.length >= 8 && normalized.length <= LIMITS.MAX_URL) {
        return normalized;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Validates a relative GitHub-repo question file path (strictly under data/exams/*.json).
 * @param {string|null|undefined} raw
 */
export function sanitizeRepoQuestionsPath(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^\.\//, "");
  if (!trimmed || trimmed.length > 200) return null;
  return REPO_PATH_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Validates a 40-character lowercase Git commit SHA (or returns null).
 * @param {string|null|undefined} raw
 */
export function sanitizeCommitSha(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return COMMIT_SHA_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Converts an exam title into a clean, safe document ID / filename slug.
 * Falls back to a timestamped ID when the title has no ASCII characters (e.g. pure Bangla).
 * @param {string} title
 */
export function slugifyExamId(title) {
  const base = String(title || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return base || `exam-${Date.now().toString(36)}`;
}

/** @param {any} value */
export function sanitizeName(value) {
  const s = String(value ?? "").trim().replace(/\s+/g, " ");
  return (s || "Student").slice(0, LIMITS.MAX_NAME);
}

/**
 * Returns 1-2 uppercase initials for an avatar fallback.
 * @param {string} name
 */
export function getInitials(name) {
  const parts = sanitizeName(name).split(" ").filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  return parts[0].slice(0, 2).toUpperCase();
}

/**
 * Safe DOM element builder. Never interprets strings as HTML.
 * @param {string} tag
 * @param {Record<string, any>} [attrs]
 * @param {...(Node|string|number|null|undefined|false)} children
 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class" || k === "className") {
      node.className = String(v);
    } else if (k === "text") {
      node.textContent = String(v);
    } else if (k === "dataset" && typeof v === "object") {
      for (const [dk, dv] of Object.entries(v)) {
        if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
      }
    } else if (k === "style" && typeof v === "object") {
      Object.assign(node.style, v);
    } else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (v === true) {
      node.setAttribute(k, "");
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/**
 * Formats seconds as MM:SS (or HH:MM:SS when >= 1 hour).
 * @param {number} totalSeconds
 */
export function formatTimer(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/**
 * Human-readable duration (e.g. "24m 15s").
 * @param {number} totalSeconds
 */
export function formatDuration(totalSeconds) {
  const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

/** @param {any} ts */
export function formatDateTime(ts) {
  const ms = toMillis(ts);
  if (!ms) return "—";
  try {
    return new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(ms)).replace(/(am|pm)/gi, (part) => part.toUpperCase());
  } catch {
    return new Date(ms).toLocaleString("en-GB", { hour12: true }).replace(/(am|pm)/gi, (part) => part.toUpperCase());
  }
}

/** @param {any} ts */
export function toDatetimeLocalValue(ts) {
  const ms = toMillis(ts);
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Returns a grade label from percentage (0..100).
 * @param {number} percent
 */
export function getGradeLabel(percent) {
  if (percent >= 80) return "A+ · Outstanding";
  if (percent >= 70) return "A · Excellent";
  if (percent >= 60) return "A- · Very Good";
  if (percent >= 50) return "B · Good";
  if (percent >= 40) return "C · Satisfactory";
  if (percent >= 33) return "D · Pass";
  return "F · Needs Practice";
}

/**
 * Evaluates password strength on a 0..4 scale.
 * @param {string} pw
 */
export function getPasswordStrength(pw) {
  const s = String(pw || "");
  if (!s) return { score: 0, label: "Use 8+ characters with letters and numbers." };
  let score = 0;
  if (s.length >= 8) score += 1;
  if (/[a-z]/.test(s) && /[A-Z]/.test(s)) score += 1;
  if (/\d/.test(s)) score += 1;
  if (/[^A-Za-z0-9]/.test(s) || s.length >= 12) score += 1;
  const labels = ["", "Weak — add uppercase, numbers, or symbols.", "Fair — add a bit more variety.", "Good password.", "Strong password."];
  return { score, label: labels[score] };
}

/**
 * Neutralizes CSV formula injection (=, +, -, @, tab, CR) and quotes safely.
 * @param {any} value
 */
export function csvCell(value) {
  let str = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

/**
 * Triggers a client-side file download (no window.open).
 * @param {string} filename
 * @param {string} content
 * @param {string} mimeType
 */
export function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Captures concise, bounded device metadata for attempt audit.
 */
export function getDeviceInfo() {
  return {
    ua: String(navigator.userAgent || "").slice(0, 240),
    platform: String(navigator.platform || "").slice(0, 60),
    screen: `${window.screen?.width || 0}x${window.screen?.height || 0}`,
  };
}

/**
 * Creates a debounced wrapper with a flush() and cancel() method.
 * @param {Function} fn
 * @param {number} delayMs
 */
export function debounce(fn, delayMs) {
  let timer = null;
  let lastArgs = null;
  const wrapped = (...args) => {
    lastArgs = args;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const a = lastArgs;
      lastArgs = null;
      fn(...a);
    }, delayMs);
  };
  wrapped.flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
      const a = lastArgs;
      lastArgs = null;
      return fn(...(a || []));
    }
    return undefined;
  };
  wrapped.cancel = () => {
    clearTimeout(timer);
    timer = null;
    lastArgs = null;
  };
  return wrapped;
}

function parseFirestoreError(err) {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.error === "string" && typeof parsed.operationType === "string") {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Extracts inner message if an Error was serialized by handleFirestoreError.
 * @param {unknown} err
 */
export function extractInnerError(err) {
  const parsed = parseFirestoreError(err);
  if (parsed) return parsed.error;
  return err instanceof Error ? err.message : String(err ?? "");
}

/**
 * Maps Firebase Auth and Firestore errors to friendly, actionable text.
 * @param {any} err
 */
export function formatError(err) {
  if (!err) return "Something went wrong. Please try again.";
  const code = err.code || "";
  switch (code) {
    case "auth/invalid-credential":
    case "auth/wrong-password":
    case "auth/user-not-found":
      return "Incorrect email or password.";
    case "auth/invalid-email":
      return "Please enter a valid email address.";
    case "auth/email-already-in-use":
      return "An account with this email already exists. Try signing in instead.";
    case "auth/weak-password":
      return "Password is too weak. Use at least 8 characters with letters and numbers.";
    case "auth/account-exists-with-different-credential":
      return "An account already exists with this email using a different sign-in method (such as email and password). Sign in with that method first, then you can link Google from your account.";
    case "auth/popup-blocked":
      return "Your browser blocked the sign-in popup. Please allow popups for this site and try again.";
    case "auth/popup-closed-by-user":
    case "auth/cancelled-popup-request":
      return "Sign-in was canceled before completion.";
    case "auth/too-many-requests":
      return "Too many attempts right now. Please wait a minute and try again.";
    case "auth/network-request-failed":
      return "Network error. Check your internet connection and try again.";
    case "auth/operation-not-allowed":
      return "Email/password sign-in is not enabled in Firebase Authentication yet. Use Continue with Google or enable it in Firebase Console.";
    case "auth/unauthorized-domain":
      return "This domain is not authorized in Firebase Authentication. Add it under Authentication → Settings → Authorized domains.";
    case "auth/user-disabled":
      return "This account has been disabled. Contact the administrator.";
    default:
      break;
  }

  const fsInfo = parseFirestoreError(err);
  const inner = fsInfo ? fsInfo.error : extractInnerError(err);
  if (inner.includes("Quota exceeded")) {
    return "Daily Firestore quota has been reached. Quota resets at midnight Pacific.";
  }
  if (inner.includes("Missing or insufficient permissions")) {
    const verbs = {
      get: "reading",
      list: "loading",
      create: "creating",
      update: "updating",
      write: "saving",
      delete: "deleting",
    };
    const verb = fsInfo ? verbs[fsInfo.operationType] || "accessing" : "accessing";
    const target = fsInfo?.path ? ` ${fsInfo.path}` : " this item";
    if (fsInfo && !fsInfo.authInfo?.userId) {
      return `Permission denied while ${verb}${target}. Please sign in again.`;
    }
    if (fsInfo && fsInfo.authInfo?.emailVerified === false) {
      return "Permission denied. Please verify your email address, then refresh or sign in again.";
    }
    return `Permission denied while ${verb}${target}. Make sure you are signed in with a verified allowed account and that the latest firestore.rules are deployed.`;
  }
  if (inner.includes("requires an index")) {
    return "A Firestore index is required for this query. Deploy firestore.indexes.json in Firebase.";
  }
  if (inner.includes("the client is offline") || inner.includes("Failed to get document because the client is offline")) {
    return "Unable to reach Firebase while offline. Check your connection and try again.";
  }
  return inner || "Something went wrong. Please try again.";
}

/**
 * Safely renders plain text mixed with Markdown/HTML image references.
 * Supported: ![alt](https://...), <img src="https://...">, and standalone image URLs.
 * All text is inserted as text nodes; arbitrary HTML is never executed.
 */
export function appendRichContent(target, value, options = {}) {
  const raw = String(value ?? "");
  const imageClass = options.imageClass || "rich-content-image";
  const pattern = /!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)|<img\b[^>]*?src\s*=\s*["'](https?:\/\/[^"']+)["'][^>]*>|https?:\/\/[^\s<>"']+\.(?:png|jpe?g|gif|webp|avif)(?:\?[^\s<>"']*)?/gi;
  let cursor = 0;
  let match;
  while ((match = pattern.exec(raw))) {
    if (match.index > cursor) target.append(document.createTextNode(raw.slice(cursor, match.index)));
    const url = match[2] || match[3] || match[0];
    const alt = match[1] || "Question illustration";
    const safe = sanitizeHttpUrl(url.replace(/[),.;]+$/, ""));
    if (safe) {
      const img = document.createElement("img");
      img.className = imageClass;
      img.src = safe;
      img.alt = alt;
      img.loading = "lazy";
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      img.addEventListener("error", () => img.replaceWith(document.createTextNode("[Image unavailable]")), { once: true });
      target.append(img);
    } else {
      target.append(document.createTextNode(match[0]));
    }
    cursor = pattern.lastIndex;
  }
  if (cursor < raw.length) target.append(document.createTextNode(raw.slice(cursor)));
  return target;
}

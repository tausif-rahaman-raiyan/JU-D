/**
 * Firestore & static GitHub-repo data access layer.
 * - Supports fast repo-hosted question banks (data/exams/<id>.json, no answers inside)
 *   alongside classic Firestore subcollection question banks.
 * - Bundles answer keys into a single examKeys/{examId} document (1 read instead of 80+)
 *   whenever <= 700 KB, falling back cleanly to examKeys/{examId}/answers/{qid}.
 * - Uses sessionStorage caching and throttled non-blocking login touches so page
 *   navigation avoids redundant Firestore round trips.
 * - Routes every Firestore failure through handleFirestoreError with OperationType and path.
 */
import { updateProfile } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  Timestamp,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { ADMIN_EMAIL, OperationType, auth, db, handleFirestoreError } from "./firebase-init.js";
import { getGitHubRepoConfig } from "./github.js";
import {
  cacheClear,
  sessionCacheGet,
  sessionCacheSet,
  setClockOffset,
} from "./state.js";
import {
  LIMITS,
  OPTION_KEYS,
  getDeviceInfo,
  getExamMarks,
  hasValidGpa,
  isValidDocId,
  sanitizeCommitSha,
  sanitizeHttpUrl,
  sanitizeName,
  sanitizeRepoQuestionsPath,
  toMillis,
} from "./utils.js?v=20261217-uppercase-am-pm";

const LOGIN_TOUCH_TTL_MS = 10 * 60 * 1000;
const PROFILE_CACHE_TTL_MS = 3 * 60 * 1000;
const EXAMS_CACHE_TTL_MS = 90 * 1000;
const QUESTIONS_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_KEY_BUNDLE_BYTES = 700 * 1000;

const TOKEN_REFRESH_COOLDOWN_MS = 15000;

/** @type {Map<string, Promise<Array<object>>>} */
const repoFetchInFlight = new Map();
/** @type {Map<string, Promise<any>>} */
const profileSyncInFlight = new Map();
/** @type {Promise<boolean>|null} */
let tokenRefreshInFlight = null;
let lastTokenRefreshAt = 0;

function isPermissionDeniedError(error) {
  if (!error) return false;
  if (error.code === "permission-denied") return true;
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes("Missing or insufficient permissions");
}

/**
 * Forces a single shared ID token refresh when a verified user receives permission-denied
 * (covers stale JWT claims right after email verification or cross-SDK auth propagation).
 */
async function refreshVerifiedTokenOnce() {
  const user = auth?.currentUser;
  if (!user || user.emailVerified !== true) return false;
  if (tokenRefreshInFlight) return tokenRefreshInFlight;
  if (Date.now() - lastTokenRefreshAt < TOKEN_REFRESH_COOLDOWN_MS) return false;
  lastTokenRefreshAt = Date.now();
  tokenRefreshInFlight = user
    .getIdToken(true)
    .then(() => true)
    .catch(() => false)
    .finally(() => {
      tokenRefreshInFlight = null;
    });
  return tokenRefreshInFlight;
}

/** Converts a Firestore Timestamp, Date, or JSON-cloned { seconds, nanoseconds } into a Timestamp or serverTimestamp(). */
function toFirestoreTimestamp(value) {
  if (!value) return serverTimestamp();
  if (value instanceof Timestamp) return value;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? Timestamp.fromDate(value) : serverTimestamp();
  }
  if (typeof value === "object") {
    if (typeof value.toMillis === "function") {
      const ms = value.toMillis();
      return Number.isFinite(ms) ? Timestamp.fromMillis(ms) : serverTimestamp();
    }
    if (typeof value.seconds === "number" && Number.isFinite(value.seconds)) {
      return new Timestamp(Math.floor(value.seconds), Math.floor(Number(value.nanoseconds || 0)));
    }
  }
  return serverTimestamp();
}

async function fsRun(operationType, path, fn) {
  try {
    return await fn();
  } catch (error) {
    if (error?.code === "jud/profile-missing") throw error;
    if (isPermissionDeniedError(error) && (await refreshVerifiedTokenOnce())) {
      try {
        return await fn();
      } catch (retryError) {
        if (retryError?.code === "jud/profile-missing") throw retryError;
        handleFirestoreError(retryError, operationType, path);
      }
    }
    handleFirestoreError(error, operationType, path);
  }
}

function shouldTouchLogin(uid) {
  try {
    const key = `jud_login_touch_${uid}`;
    const last = Number(sessionStorage.getItem(key) || 0);
    if (last && Date.now() - last < LOGIN_TOUCH_TTL_MS) return false;
    sessionStorage.setItem(key, String(Date.now()));
    return true;
  } catch {
    return true;
  }
}

function utf8ByteLength(str) {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str).length;
  }
  return str.length * 2;
}

/**
 * Synchronously reads a cached user profile for the current browser tab session.
 * @param {string} uid
 */
export function getCachedUserProfile(uid) {
  if (!uid) return null;
  return sessionCacheGet(`profile_${uid}`, PROFILE_CACHE_TTL_MS);
}

/**
 * Ensures the user profile document exists and touches lastLoginAt in the background.
 * Uses sessionStorage cache across page navigations so opening exam/history/result
 * does not block on extra Firestore round trips.
 * @param {import('firebase/auth').User} user
 */
export async function syncUserProfile(user) {
  const path = `users/${user.uid}`;
  const ref = doc(db, "users", user.uid);
  const cacheKey = `profile_${user.uid}`;
  const safePhoto = sanitizeHttpUrl(user.photoURL);
  const safeDisplayName = user.displayName ? sanitizeName(user.displayName) : "";
  const userEmailLower = String(user.email || "").toLowerCase();

  const cached = sessionCacheGet(cacheKey, PROFILE_CACHE_TTL_MS);
  if (cached && typeof cached.email === "string" && cached.email.toLowerCase() === userEmailLower) {
    if (shouldTouchLogin(user.uid)) {
      updateDoc(ref, { lastLoginAt: serverTimestamp() }).catch(() => {});
    }
    return cached;
  }

  if (profileSyncInFlight.has(user.uid)) {
    return profileSyncInFlight.get(user.uid);
  }

  const syncPromise = (async () => {
    const snap = await fsRun(OperationType.GET, path, () => getDoc(ref));
    const isAdmin = userEmailLower === ADMIN_EMAIL && user.emailVerified === true;

    if (!snap.exists()) {
      const payload = {
        name: sanitizeName(user.displayName || user.email),
        email: user.email,
        role: isAdmin ? "admin" : "student",
        attemptsStarted: false,
        createdAt: serverTimestamp(),
        lastLoginAt: serverTimestamp(),
      };
      if (safePhoto) payload.photoURL = safePhoto;
      await fsRun(OperationType.CREATE, path, () => setDoc(ref, payload));
      shouldTouchLogin(user.uid);
      const created = {
        id: user.uid,
        name: payload.name,
        email: payload.email,
        role: payload.role,
        attemptsStarted: false,
        ...(safePhoto ? { photoURL: safePhoto } : {}),
        createdAt: Date.now(),
        lastLoginAt: Date.now(),
      };
      sessionCacheSet(cacheKey, created);
      return created;
    }

    const data = snap.data();
    const patch = {};
    let needsWrite = shouldTouchLogin(user.uid);
    if (safePhoto && data.photoURL !== safePhoto) {
      patch.photoURL = safePhoto;
      needsWrite = true;
    }
    if (safeDisplayName && data.name !== safeDisplayName && !data.attemptsStarted) {
      patch.name = safeDisplayName;
      needsWrite = true;
    }
    if (needsWrite) {
      patch.lastLoginAt = serverTimestamp();
      // Fire-and-forget so existing users do not wait for a write before seeing the page.
      updateDoc(ref, patch).catch(() => {});
    }

    const profile = {
      id: user.uid,
      ...data,
      ...(patch.photoURL ? { photoURL: patch.photoURL } : {}),
      ...(patch.name ? { name: patch.name } : {}),
      lastLoginAt: needsWrite ? Date.now() : data.lastLoginAt,
    };
    sessionCacheSet(cacheKey, profile);
    return profile;
  })();

  profileSyncInFlight.set(user.uid, syncPromise);
  try {
    return await syncPromise;
  } finally {
    if (profileSyncInFlight.get(user.uid) === syncPromise) {
      profileSyncInFlight.delete(user.uid);
    }
  }
}

/** @param {string} uid */
export async function getUserProfile(uid) {
  const path = `users/${uid}`;
  const snap = await fsRun(OperationType.GET, path, () => getDoc(doc(db, "users", uid)));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

/**
 * Update the signed-in student's public profile and synchronize existing leaderboard rows.
 * Scores and attempt snapshots are never modified.
 * @param {{name:string, photoURL:string|null, avatarDataUrl?:string|null}} profile
 */
export async function updateUserProfile(profile) {
  const user = auth?.currentUser;
  if (!user) throw new Error("Please sign in before editing your profile.");
  const name = sanitizeName(profile?.name);
  if (!name || name.length > 120) throw new Error("Name must be between 1 and 120 characters.");
  const rawPhoto = typeof profile?.photoURL === "string" ? profile.photoURL.trim() : "";
  const photoURL = rawPhoto ? sanitizeHttpUrl(rawPhoto) : null;
  if (rawPhoto && !photoURL) throw new Error("Enter a valid HTTP or HTTPS profile image URL.");
  const avatarDataUrl = typeof profile?.avatarDataUrl === "string" ? profile.avatarDataUrl.trim() : "";
  if (avatarDataUrl && (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(avatarDataUrl) || avatarDataUrl.length > 60000)) {
    throw new Error("Profile image data is invalid or too large. Please choose another image.");
  }

  await updateProfile(user, { displayName: name, photoURL });
  await fsRun(OperationType.UPDATE, `users/${user.uid}`, () =>
    updateDoc(doc(db, "users", user.uid), { name, photoURL, avatarDataUrl: avatarDataUrl || null })
  );

  const cached = sessionCacheGet(`profile_${user.uid}`, PROFILE_CACHE_TTL_MS);
  sessionCacheSet(`profile_${user.uid}`, {
    ...(cached || { id: user.uid, email: user.email, role: user.email === ADMIN_EMAIL ? "admin" : "student" }),
    name,
    photoURL,
    avatarDataUrl: avatarDataUrl || null,
  });

  let syncedEntries = 0;
  let failedEntries = 0;
  const exams = await listPublishedExams(false);
  for (const exam of exams) {
    try {
      const entries = await fsRun(OperationType.LIST, `leaderboard/${exam.id}/entries`, () =>
        getDocs(query(
          collection(db, "leaderboard", exam.id, "entries"),
          where("totalScoreMilli", ">=", 0),
          limit(100)
        ))
      );
      const own = entries.docs.find((entry) => entry.id === user.uid);
      if (own) {
        await fsRun(OperationType.UPDATE, `leaderboard/${exam.id}/entries/${user.uid}`, () =>
          updateDoc(own.ref, { name, photoURL, avatarDataUrl: avatarDataUrl || null })
        );
        syncedEntries += 1;
      }
    } catch {
      failedEntries += 1;
    }
  }
  cacheClear("admin_data");
  for (const exam of exams) cacheClear(`lb_${exam.id}`);
  return { name, photoURL, avatarDataUrl: avatarDataUrl || null, syncedEntries, failedEntries };
}

/**
 * Saves the student's SSC/HSC GPA (editable by student only before attemptsStarted is true).
 * @param {string} uid
 * @param {{ ssc:number, hsc:number, gpaMarks:number, gpaMarksMilli:number }} calc
 */
export async function saveStudentGpa(uid, calc) {
  const path = `users/${uid}`;
  const isSelf = Boolean(auth?.currentUser && auth.currentUser.uid === uid);
  if (isSelf && !getCachedUserProfile(uid)) {
    await syncUserProfile(auth.currentUser);
  }
  const gpa = {
    ssc: calc.ssc,
    hsc: calc.hsc,
    gpaMarks: calc.gpaMarks,
    gpaMarksMilli: calc.gpaMarksMilli,
    savedAt: serverTimestamp(),
  };
  const doUpdate = () => fsRun(OperationType.UPDATE, path, () => updateDoc(doc(db, "users", uid), { gpa }));
  try {
    await doUpdate();
  } catch (err) {
    const raw = String(err?.message || "");
    if (isSelf && (err?.code === "not-found" || raw.includes("No document to update"))) {
      cacheClear(`profile_${uid}`);
      await syncUserProfile(auth.currentUser);
      await doUpdate();
    } else {
      throw err;
    }
  }
  const cached = sessionCacheGet(`profile_${uid}`, PROFILE_CACHE_TTL_MS);
  if (cached) {
    sessionCacheSet(`profile_${uid}`, {
      ...cached,
      gpa: { ...calc, savedAt: Date.now() },
    });
  } else {
    cacheClear(`profile_${uid}`);
  }
  return { ...calc };
}

/**
 * Admin-only update of any student's GPA (even after attemptsStarted).
 * @param {string} uid
 * @param {{ ssc:number, hsc:number, gpaMarks:number, gpaMarksMilli:number }} calc
 */
export async function adminUpdateStudentGpa(uid, calc) {
  const res = await saveStudentGpa(uid, calc);
  cacheClear("admin_data");
  return res;
}

/**
 * Subscribes to published exams in real time (bounded at 100 docs, sorted client-side).
 * Keeps sessionStorage warm for instant navigation to exam.html and leaderboard.html.
 * @param {(exams: any[]) => void} onData
 * @param {(err: Error) => void} onError
 */
export function subscribePublishedExams(onData, onError) {
  const path = "exams";
  const q = query(collection(db, "exams"), where("status", "==", "published"), limit(100));
  let unsub = () => {};
  let disposed = false;
  let retried = false;

  const attach = () => {
    unsub = onSnapshot(
      q,
      (snap) => {
        const list = snap.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
        sessionCacheSet("published_exams", list);
        onData(list);
      },
      async (error) => {
        if (!disposed && !retried && isPermissionDeniedError(error) && (await refreshVerifiedTokenOnce())) {
          retried = true;
          try {
            unsub();
          } catch {
            // ignore
          }
          if (!disposed) attach();
          return;
        }
        try {
          handleFirestoreError(error, OperationType.LIST, path);
        } catch (wrapped) {
          if (onError) onError(wrapped);
        }
      }
    );
  };

  attach();
  return () => {
    disposed = true;
    try {
      unsub();
    } catch {
      // ignore
    }
  };
}

/** Lists published exams once (cached in sessionStorage for 90s). */
export async function listPublishedExams(useCache = true) {
  if (useCache) {
    const cached = sessionCacheGet("published_exams", EXAMS_CACHE_TTL_MS);
    if (cached) return cached;
  }
  const snap = await fsRun(OperationType.LIST, "exams", () =>
    getDocs(query(collection(db, "exams"), where("status", "==", "published"), limit(100)))
  );
  const list = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
  sessionCacheSet("published_exams", list);
  return list;
}

/** Lists all exams (admin only). */
export async function listAllExams() {
  const snap = await fsRun(OperationType.LIST, "exams", () =>
    getDocs(query(collection(db, "exams"), limit(200)))
  );
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
}

/**
 * Synchronously looks up cached exam metadata from the current browser tab session.
 * @param {string} examId
 */
export function getCachedExam(examId) {
  const direct = sessionCacheGet(`exam_${examId}`, EXAMS_CACHE_TTL_MS);
  if (direct) return direct;
  const list = sessionCacheGet("published_exams", EXAMS_CACHE_TTL_MS);
  if (Array.isArray(list)) {
    const found = list.find((e) => e && e.id === examId);
    if (found) return found;
  }
  return null;
}

/**
 * Fetches an exam metadata document (uses short session cache when useCache is true).
 * @param {string} examId
 * @param {boolean} [useCache=true]
 */
export async function getExam(examId, useCache = true) {
  if (useCache) {
    const cached = getCachedExam(examId);
    if (cached) return cached;
  }
  const path = `exams/${examId}`;
  const snap = await fsRun(OperationType.GET, path, () => getDoc(doc(db, "exams", examId)));
  if (!snap.exists()) return null;
  const exam = { id: snap.id, ...snap.data() };
  sessionCacheSet(`exam_${examId}`, exam);
  return exam;
}

/**
 * Normalizes a list of public questions and strips any answer/explanation fields
 * so static repo files never leak keys into the exam runner state.
 */
function normalizePublicQuestions(rawList, defaultSubject = "") {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((q) => q && typeof q === "object")
    .map((q, idx) => {
      const options = { A: "", B: "", C: "", D: "" };
      for (const k of OPTION_KEYS) {
        options[k] = typeof q.options?.[k] === "string" ? q.options[k].trim() : "";
      }
      const id = q.id !== undefined && q.id !== null ? String(q.id).trim() : `q${idx + 1}`;
      return {
        id,
        question: typeof q.question === "string" ? q.question.trim() : "",
        options,
        subject:
          typeof q.subject === "string" && q.subject.trim()
            ? q.subject.trim()
            : defaultSubject || "",
        image: sanitizeHttpUrl(q.image) || null,
        order: Number.isInteger(q.order) ? q.order : idx,
      };
    });
}

/**
 * Fetches questions from a JSON file under data/exams/<id>.json directly from
 * GitHub's live raw CDN (pinned to the exact commit SHA when saved via auto-upload,
 * so new and edited exams appear immediately without running GitHub Actions).
 * Falls back cleanly to jsDelivr (for pinned commits) and same-origin ./data/exams/.
 * Uses CORS-simple GET requests (no custom headers) to avoid preflight latency.
 * @param {string} examId
 * @param {string} safePath
 * @param {{ versionMs?: number, commitSha?: string|null, defaultSubject?: string, useCache?: boolean }} [opts]
 */
async function fetchRepoQuestions(examId, safePath, opts = {}) {
  const versionMs = Number(opts.versionMs || 0);
  const commitSha = sanitizeCommitSha(opts.commitSha);
  const defaultSubject = opts.defaultSubject || "";
  const useCache = opts.useCache !== false;

  const ver = versionMs ? String(Math.floor(versionMs)) : "0";
  const cacheToken = commitSha || ver;
  const cacheKey = `exam_q_${examId}_${cacheToken}`;
  if (useCache) {
    const cached = sessionCacheGet(cacheKey, QUESTIONS_CACHE_TTL_MS);
    if (Array.isArray(cached) && cached.length) return cached;
  }

  const flightKey = `${safePath}@${cacheToken}`;
  if (useCache && repoFetchInFlight.has(flightKey)) {
    return repoFetchInFlight.get(flightKey);
  }

  const { owner, repo, branch } = getGitHubRepoConfig();
  const encOwner = encodeURIComponent(owner);
  const encRepo = encodeURIComponent(repo);
  const encBranch = branch.split("/").map(encodeURIComponent).join("/");
  const bust = encodeURIComponent(useCache ? ver : String(Date.now()));

  /** @type {Array<{ url: string, sameOrigin: boolean }>} */
  const candidates = [];
  if (commitSha && useCache) {
    candidates.push({ url: `https://raw.githubusercontent.com/${encOwner}/${encRepo}/${commitSha}/${safePath}`, sameOrigin: false });
    candidates.push({ url: `https://cdn.jsdelivr.net/gh/${encOwner}/${encRepo}@${commitSha}/${safePath}`, sameOrigin: false });
    candidates.push({ url: `./${safePath}?v=${encodeURIComponent(commitSha)}`, sameOrigin: true });
  } else if (commitSha && !useCache) {
    candidates.push({ url: `https://raw.githubusercontent.com/${encOwner}/${encRepo}/${encBranch}/${safePath}?t=${bust}`, sameOrigin: false });
    candidates.push({ url: `https://raw.githubusercontent.com/${encOwner}/${encRepo}/${commitSha}/${safePath}`, sameOrigin: false });
    candidates.push({ url: `./${safePath}?t=${bust}`, sameOrigin: true });
  } else {
    candidates.push({ url: `https://raw.githubusercontent.com/${encOwner}/${encRepo}/${encBranch}/${safePath}?v=${bust}`, sameOrigin: false });
    candidates.push({ url: `./${safePath}?v=${bust}`, sameOrigin: true });
  }

  const promise = (async () => {
    let lastStatus = 0;
    let lastError = null;
    for (const candidate of candidates) {
      try {
        const resp = await fetch(candidate.url, {
          credentials: candidate.sameOrigin ? "same-origin" : "omit",
          cache: useCache ? "default" : "no-store",
        });
        if (!resp.ok) {
          lastStatus = resp.status;
          continue;
        }
        const payload = await resp.json();
        const rawList = Array.isArray(payload) ? payload : Array.isArray(payload?.questions) ? payload.questions : null;
        if (!rawList) {
          lastError = new Error(`Question file at ${safePath} does not contain a valid "questions" array.`);
          continue;
        }
        const subjectFallback = defaultSubject || (typeof payload?.exam?.subject === "string" ? payload.exam.subject : "");
        const normalized = normalizePublicQuestions(rawList, subjectFallback);
        if (normalized.length) {
          sessionCacheSet(cacheKey, normalized);
        }
        return normalized;
      } catch (err) {
        lastError = err;
      }
    }
    if (lastStatus === 404) {
      throw new Error(
        `Question file not found at ${safePath}. Save the exam from Admin with GitHub auto-upload enabled (or upload the file to data/exams/ on GitHub), then reload.`
      );
    }
    if (lastStatus) {
      throw new Error(`Could not load question file from ${safePath} (HTTP ${lastStatus}).`);
    }
    throw lastError instanceof Error ? lastError : new Error(`Could not load question file from ${safePath}.`);
  })();

  if (useCache) {
    repoFetchInFlight.set(flightKey, promise);
  }
  try {
    return await promise;
  } finally {
    if (useCache && repoFetchInFlight.get(flightKey) === promise) {
      repoFetchInFlight.delete(flightKey);
    }
  }
}

/**
 * Starts downloading a repo-hosted exam's JSON file in the background
 * (used to overlap the fetch with Firebase auth initialization).
 * @param {any} exam
 */
export function prefetchRepoQuestions(exam) {
  if (!exam || exam.questionSource !== "repo" || !isValidDocId(exam.id)) return;
  const safePath = sanitizeRepoQuestionsPath(exam.questionsPath || `data/exams/${exam.id}.json`);
  if (!safePath) return;
  fetchRepoQuestions(exam.id, safePath, {
    versionMs: toMillis(exam.updatedAt),
    commitSha: exam.questionsCommit || null,
    defaultSubject: exam.subject || "",
    useCache: true,
  }).catch(() => {});
}

/**
 * Loads public questions for an exam — directly from GitHub when
 * questionSource === "repo", otherwise from Firestore (with session caching).
 * @param {string} examId
 * @param {any} [examHint=null]
 * @param {boolean} [useCache=true]
 */
export async function getExamQuestions(examId, examHint = null, useCache = true) {
  const exam = examHint || (useCache ? getCachedExam(examId) : null);
  if (exam?.questionSource === "repo") {
    const safePath = sanitizeRepoQuestionsPath(exam.questionsPath || `data/exams/${examId}.json`);
    if (!safePath) {
      throw new Error("This exam has an invalid repository question path.");
    }
    return fetchRepoQuestions(examId, safePath, {
      versionMs: toMillis(exam.updatedAt),
      commitSha: exam.questionsCommit || null,
      defaultSubject: exam.subject || "",
      useCache,
    });
  }

  const ver = exam ? String(Math.floor(toMillis(exam.updatedAt) || 0)) : "";
  if (useCache && ver) {
    const cached = sessionCacheGet(`exam_q_${examId}_${ver}`, QUESTIONS_CACHE_TTL_MS);
    if (Array.isArray(cached) && cached.length) return cached;
  }

  const path = `exams/${examId}/questions`;
  const snap = await fsRun(OperationType.LIST, path, () =>
    getDocs(query(collection(db, "exams", examId, "questions"), orderBy("order"), limit(LIMITS.MAX_QUESTIONS)))
  );
  const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  if (list.length && ver) {
    sessionCacheSet(`exam_q_${examId}_${ver}`, list);
  }
  return list;
}

/**
 * Builds the public JSON file to commit under data/exams/<examId>.json.
 * Strips all answers and explanations so answer keys stay strictly in Firestore.
 * @param {string} examId
 * @param {object} meta
 * @param {Array<object>} questions
 */
export function buildPublicRepoPayload(examId, meta, questions) {
  return {
    exam: {
      id: examId,
      title: String(meta.title || "").trim().slice(0, LIMITS.MAX_TITLE),
      description: String(meta.description || "").trim().slice(0, LIMITS.MAX_DESC),
      subject: meta.subject,
      durationMinutes: Number(meta.durationMinutes || LIMITS.DEFAULT_DURATION_MIN),
      totalQuestions: questions.length,
      marksPerQuestion: meta.marksPerQuestionMilli / 1000,
      negativeMarking: meta.negativeMarkingMilli / 1000,
      shuffleQuestions: Boolean(meta.shuffleQuestions),
      shuffleOptions: Boolean(meta.shuffleOptions),
      instructions: (meta.instructions || [])
        .slice(0, LIMITS.MAX_INSTRUCTIONS)
        .map((s) => String(s).trim().slice(0, LIMITS.MAX_INSTRUCTION_LEN))
        .filter(Boolean),
    },
    questions: questions.map((q, idx) => ({
      id: String(q.id).trim(),
      question: String(q.question).trim().slice(0, LIMITS.MAX_QUESTION),
      subject: (q.subject && String(q.subject).trim() ? String(q.subject).trim() : meta.subject).slice(0, LIMITS.MAX_SUBJECT),
      options: {
        A: String(q.options.A).trim().slice(0, LIMITS.MAX_OPTION),
        B: String(q.options.B).trim().slice(0, LIMITS.MAX_OPTION),
        C: String(q.options.C).trim().slice(0, LIMITS.MAX_OPTION),
        D: String(q.options.D).trim().slice(0, LIMITS.MAX_OPTION),
      },
      image: sanitizeHttpUrl(q.image) || null,
      images: Array.isArray(q.images) ? q.images.map(sanitizeHttpUrl).filter(Boolean) : [],
      optionImages: Object.fromEntries(["A", "B", "C", "D"].map((key) => [key, (Array.isArray(q.optionImages?.[key]) ? q.optionImages[key] : []).map(sanitizeHttpUrl).filter(Boolean)])),
      order: idx,
    })),
  };
}

/**
 * Fetches restricted answer keys (only allowed for admin or verified student after submission).
 * Reads the single bundled examKeys/{examId} doc first (1 read), falling back to the
 * legacy examKeys/{examId}/answers/{qid} subcollection when no bundle exists.
 * @param {string} examId
 * @returns {Promise<Map<string, { answer: string, explanation: string }>>}
 */
export async function getExamKeys(examId) {
  const bundlePath = `examKeys/${examId}`;
  const bundleSnap = await fsRun(OperationType.GET, bundlePath, () =>
    getDoc(doc(db, "examKeys", examId))
  );
  if (bundleSnap.exists()) {
    const data = bundleSnap.data();
    if (data && data.answers && typeof data.answers === "object") {
      return new Map(Object.entries(data.answers));
    }
  }

  const subPath = `examKeys/${examId}/answers`;
  const snap = await fsRun(OperationType.LIST, subPath, () =>
    getDocs(query(collection(db, "examKeys", examId, "answers"), limit(LIMITS.MAX_QUESTIONS)))
  );
  const map = new Map();
  snap.docs.forEach((d) => map.set(d.id, d.data()));
  return map;
}

/**
 * Creates or updates an exam and its questions/answer keys.
 * - When meta.questionSource === "repo", skips uploading individual question documents
 *   to Firestore and stores only metadata (1 doc) + answer-key bundle (1 doc).
 * - Always bundles answer keys into examKeys/{id} when <= 700 KB (else subcollection).
 * @param {object} meta
 * @param {Array<object>} questions
 * @param {string|null} editingId
 */
export async function saveExamWithQuestions(meta, questions, editingId = null) {
  const isRepo = meta.questionSource === "repo";
  const customId = typeof meta.customId === "string" ? meta.customId.trim() : "";
  if (!editingId && customId && !isValidDocId(customId)) {
    throw new Error('Exam ID must contain only letters, numbers, "_" or "-" (max 128 chars).');
  }
  const id = editingId || customId || `exam-${crypto.randomUUID()}`;
  const questionsPath = isRepo ? `data/exams/${id}.json` : null;
  if (isRepo && !sanitizeRepoQuestionsPath(questionsPath)) {
    throw new Error("Could not build a valid data/exams/<id>.json path for this Exam ID.");
  }

  const examRef = doc(db, "exams", id);
  const examPath = `exams/${id}`;

  if (!editingId && customId) {
    const existing = await fsRun(OperationType.GET, examPath, () => getDoc(examRef));
    if (existing.exists()) {
      throw new Error(`An exam with ID "${id}" already exists. Choose a different Exam ID.`);
    }
  }

  const totalQuestions = questions.length;
  const totalMarksMilli = totalQuestions * meta.marksPerQuestionMilli;
  const safeCommit = isRepo ? sanitizeCommitSha(meta.questionsCommit) : null;
  const payload = {
    title: meta.title.trim().slice(0, LIMITS.MAX_TITLE),
    description: (meta.description || "").trim().slice(0, LIMITS.MAX_DESC),
    subject: meta.subject,
    questionSource: isRepo ? "repo" : "firestore",
    questionsPath,
    ...(safeCommit ? { questionsCommit: safeCommit } : {}),
    durationMinutes: meta.durationMinutes,
    totalQuestions,
    marksPerQuestionMilli: meta.marksPerQuestionMilli,
    marksPerQuestion: meta.marksPerQuestionMilli / 1000,
    negativeMarkingMilli: meta.negativeMarkingMilli,
    negativeMarking: meta.negativeMarkingMilli / 1000,
    totalMarksMilli,
    totalMarks: totalMarksMilli / 1000,
    shuffleQuestions: false,
    shuffleOptions: false,
    status: meta.status,
    instructions: (meta.instructions || [])
      .slice(0, LIMITS.MAX_INSTRUCTIONS)
      .map((s) => String(s).trim().slice(0, LIMITS.MAX_INSTRUCTION_LEN))
      .filter(Boolean),
    startAt: meta.startAtMs ? Timestamp.fromMillis(meta.startAtMs) : null,
    endAt: meta.endAtMs ? Timestamp.fromMillis(meta.endAtMs) : null,
    updatedAt: serverTimestamp(),
  };

  if (editingId) {
    const existingSnap = await fsRun(OperationType.GET, examPath, () => getDoc(examRef));
    const existingData = existingSnap.exists() ? existingSnap.data() : null;
    const existingCreated = existingData?.createdAt;
    const preservedCreatedAt =
      existingCreated instanceof Timestamp || typeof existingCreated?.toMillis === "function"
        ? existingCreated
        : serverTimestamp();
    const preservedDisplayOrder = Number.isInteger(existingData?.displayOrder) ? existingData.displayOrder : null;
    // Keep the administrator's card order when an exam is edited.
    await fsRun(existingSnap.exists() ? OperationType.UPDATE : OperationType.CREATE, examPath, () =>
      setDoc(examRef, { ...payload, ...(preservedDisplayOrder ? { displayOrder: preservedDisplayOrder } : {}), createdAt: preservedCreatedAt })
    );
    const [oldQ, oldK] = await Promise.all([
      fsRun(OperationType.LIST, `exams/${id}/questions`, () =>
        getDocs(query(collection(db, "exams", id, "questions"), limit(LIMITS.MAX_QUESTIONS)))
      ),
      fsRun(OperationType.LIST, `examKeys/${id}/answers`, () =>
        getDocs(query(collection(db, "examKeys", id, "answers"), limit(LIMITS.MAX_QUESTIONS)))
      ),
    ]);
    for (let i = 0; i < oldQ.docs.length; i += 400) {
      const batch = writeBatch(db);
      oldQ.docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
      await fsRun(OperationType.DELETE, `exams/${id}/questions`, () => batch.commit());
    }
    for (let i = 0; i < oldK.docs.length; i += 400) {
      const batch = writeBatch(db);
      oldK.docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
      await fsRun(OperationType.DELETE, `examKeys/${id}/answers`, () => batch.commit());
    }
  } else {
    payload.createdAt = serverTimestamp();
    await fsRun(OperationType.CREATE, examPath, () => setDoc(examRef, payload));
  }

  // Save answer keys in 1 single bundled document when <= 700 KB (1 read on submit).
  const answersMap = {};
  for (const q of questions) {
    const qid = String(q.id).trim();
    answersMap[qid] = {
      answer: q.answer,
      explanation: String(q.explanation || "").trim().slice(0, LIMITS.MAX_EXPLANATION),
    };
  }
  const bundleRef = doc(db, "examKeys", id);
  const useBundle = utf8ByteLength(JSON.stringify(answersMap)) <= MAX_KEY_BUNDLE_BYTES;
  if (useBundle) {
    await fsRun(OperationType.WRITE, `examKeys/${id}`, () =>
      setDoc(bundleRef, {
        answers: answersMap,
        count: totalQuestions,
        updatedAt: serverTimestamp(),
      })
    );
  } else {
    if (editingId) {
      await fsRun(OperationType.DELETE, `examKeys/${id}`, () => deleteDoc(bundleRef)).catch(() => {});
    }
    for (let i = 0; i < questions.length; i += 400) {
      const batch = writeBatch(db);
      questions.slice(i, i + 400).forEach((q) => {
        const qid = String(q.id).trim();
        batch.set(doc(db, "examKeys", id, "answers", qid), answersMap[qid]);
      });
      await fsRun(OperationType.WRITE, `examKeys/${id}/answers`, () => batch.commit());
    }
  }

  // Only upload individual question docs when stored in Firestore.
  if (!isRepo) {
    for (let i = 0; i < questions.length; i += 400) {
      const batch = writeBatch(db);
      questions.slice(i, i + 400).forEach((q, j) => {
        const qid = String(q.id).trim();
        const safeImage = sanitizeHttpUrl(q.image);
        batch.set(doc(db, "exams", id, "questions", qid), {
          id: qid,
          question: String(q.question).trim().slice(0, LIMITS.MAX_QUESTION),
          options: {
            A: String(q.options.A).trim().slice(0, LIMITS.MAX_OPTION),
            B: String(q.options.B).trim().slice(0, LIMITS.MAX_OPTION),
            C: String(q.options.C).trim().slice(0, LIMITS.MAX_OPTION),
            D: String(q.options.D).trim().slice(0, LIMITS.MAX_OPTION),
          },
          subject: (q.subject && String(q.subject).trim() ? String(q.subject).trim() : meta.subject).slice(0, LIMITS.MAX_SUBJECT),
          image: safeImage || null,
          images: Array.isArray(q.images) ? q.images.map(sanitizeHttpUrl).filter(Boolean) : [],
          optionImages: Object.fromEntries(["A", "B", "C", "D"].map((key) => [
            key,
            (Array.isArray(q.optionImages?.[key]) ? q.optionImages[key] : []).map(sanitizeHttpUrl).filter(Boolean),
          ])),
          order: i + j,
        });
      });
      await fsRun(OperationType.WRITE, `exams/${id}/questions`, () => batch.commit());
    }
  }

  cacheClear("published_exams");
  cacheClear(`exam_${id}`);
  cacheClear(`exam_q_${id}`);
  cacheClear("admin_data");
  return id;
}

/** @param {string} examId @param {'draft'|'published'|'archived'} status */
/** Save administrator-controlled exam card order. */
export async function saveExamDisplayOrder(examIds) {
  const ids = [...new Set((Array.isArray(examIds) ? examIds : []).filter((id) => typeof id === "string" && id.length <= 128))];
  for (let i = 0; i < ids.length; i++) {
    await fsRun(OperationType.UPDATE, `exams/${ids[i]}`, () =>
      updateDoc(doc(db, "exams", ids[i]), { displayOrder: i + 1, updatedAt: serverTimestamp() })
    );
  }
  cacheClear("published_exams"); cacheClear("admin_data");
  ids.forEach((id) => cacheClear(`exam_${id}`));
}

export async function setExamStatus(examId, status) {
  await fsRun(OperationType.UPDATE, `exams/${examId}`, () =>
    updateDoc(doc(db, "exams", examId), { status, updatedAt: serverTimestamp() })
  );
  cacheClear("published_exams");
  cacheClear(`exam_${examId}`);
  cacheClear("admin_data");
}

/** Deletes an exam and its question/key documents (attempts keep questionsSnapshot). */
export async function deleteExamCascade(examId) {
  const [qs, ks] = await Promise.all([
    fsRun(OperationType.LIST, `exams/${examId}/questions`, () =>
      getDocs(query(collection(db, "exams", examId, "questions"), limit(LIMITS.MAX_QUESTIONS)))
    ),
    fsRun(OperationType.LIST, `examKeys/${examId}/answers`, () =>
      getDocs(query(collection(db, "examKeys", examId, "answers"), limit(LIMITS.MAX_QUESTIONS)))
    ),
  ]);
  for (let i = 0; i < qs.docs.length; i += 400) {
    const b = writeBatch(db);
    qs.docs.slice(i, i + 400).forEach((d) => b.delete(d.ref));
    await fsRun(OperationType.DELETE, `exams/${examId}/questions`, () => b.commit());
  }
  for (let i = 0; i < ks.docs.length; i += 400) {
    const b = writeBatch(db);
    ks.docs.slice(i, i + 400).forEach((d) => b.delete(d.ref));
    await fsRun(OperationType.DELETE, `examKeys/${examId}/answers`, () => b.commit());
  }
  const finalBatch = writeBatch(db);
  finalBatch.delete(doc(db, "examKeys", examId));
  finalBatch.delete(doc(db, "exams", examId));
  await fsRun(OperationType.DELETE, `exams/${examId}`, () => finalBatch.commit());
  cacheClear("published_exams");
  cacheClear(`exam_${examId}`);
  cacheClear(`exam_q_${examId}`);
  cacheClear("admin_data");
}

/** Duplicates an existing exam as a Firestore draft with all questions and keys copied. */
export async function duplicateExam(examId) {
  const [exam, keys] = await Promise.all([getExam(examId, false), getExamKeys(examId)]);
  if (!exam) throw new Error("Exam not found.");
  const questions = await getExamQuestions(examId, exam, false);
  const marks = getExamMarks(exam);
  const merged = questions.map((q) => ({
    id: q.id,
    question: q.question,
    options: q.options,
    image: q.image || null,
    subject: q.subject || exam.subject,
    answer: keys.get(q.id)?.answer || "A",
    explanation: keys.get(q.id)?.explanation || "",
  }));
  return saveExamWithQuestions(
    {
      title: `${exam.title} (Copy)`.slice(0, LIMITS.MAX_TITLE),
      description: exam.description || "",
      subject: exam.subject,
      questionSource: "firestore",
      durationMinutes: exam.durationMinutes || LIMITS.DEFAULT_DURATION_MIN,
      marksPerQuestionMilli: marks.marksPerQuestionMilli,
      negativeMarkingMilli: marks.negativeMarkingMilli,
      shuffleQuestions: exam.shuffleQuestions !== false,
      shuffleOptions: exam.shuffleOptions !== false,
      status: "draft",
      instructions: exam.instructions || [],
      startAtMs: toMillis(exam.startAt),
      endAtMs: toMillis(exam.endAt),
    },
    merged,
    null
  );
}

/** @param {string} examId @param {string} uid */
export async function getAttempt(examId, uid, attemptId = null) {
  if (attemptId) {
    const path = `attempts/${attemptId}`;
    const snap = await fsRun(OperationType.GET, path, () => getDoc(doc(db, "attempts", attemptId)));
    return snap.exists() ? { id: snap.id, ...snap.data() } : null;
  }
  const attempts = await listUserAttempts(uid);
  const matching = attempts.filter((item) => item.examId === examId);
  return matching.find((item) => item.status === "in_progress") || matching[0] || null;
}

/** Lists all attempts belonging to a specific user (bounded at 100, cached in session). */
export async function listUserAttempts(uid) {
  const snap = await fsRun(OperationType.LIST, "attempts", () =>
    getDocs(query(collection(db, "attempts"), where("uid", "==", uid), limit(100)))
  );
  const list = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => toMillis(b.submittedAt || b.startedAt) - toMillis(a.submittedAt || a.startedAt));
  // Store lightweight summary entries in sessionStorage (skip huge questionsSnapshot arrays).
  const compact = list.map(({ questionsSnapshot: _q, ...rest }) => rest);
  sessionCacheSet(`user_attempts_${uid}`, compact);
  return list;
}

/** Lists all attempts (admin only). */
export async function listAllAttempts() {
  const snap = await fsRun(OperationType.LIST, "attempts", () =>
    getDocs(query(collection(db, "attempts"), limit(500)))
  );
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => toMillis(b.startedAt) - toMillis(a.startedAt));
}

/** Lists all users (admin only). */
export async function listAllUsers() {
  const snap = await fsRun(OperationType.LIST, "users", () =>
    getDocs(query(collection(db, "users"), limit(500)))
  );
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => toMillis(b.lastLoginAt || b.createdAt) - toMillis(a.lastLoginAt || a.createdAt));
}

/**
 * Atomically starts a one-time attempt and locks the student's GPA via a transaction.
 */
export async function createAttemptAtomic({ exam, user, isAdmin, shuffleSeed, order, optionMap }) {
  // Every start gets a unique immutable record so completed attempts remain available.
  const attemptToken = globalThis.crypto?.randomUUID?.().replace(/-/g, "").slice(0, 12) || `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const attemptId = `${exam.id}_${user.uid}_${attemptToken}`;
  const attemptRef = doc(db, "attempts", attemptId);
  const userRef = doc(db, "users", user.uid);
  const path = `attempts/${attemptId}`;
  const marks = getExamMarks(exam);

  // Ensure users/{uid} exists before the transaction so tx.update and getAfter succeed
  // even when the background profile sync in guard.js is still in flight.
  if (!getCachedUserProfile(user.uid)) {
    await syncUserProfile(user);
  }

  const runTx = () =>
    fsRun(OperationType.WRITE, path, () =>
      runTransaction(db, async (tx) => {
        const [attemptSnap, userSnap] = await Promise.all([tx.get(attemptRef), tx.get(userRef)]);
        if (attemptSnap.exists()) {
          throw new Error("Attempt already exists; refreshing to resume.");
        }
        if (!userSnap.exists()) {
          const missing = new Error("User profile not created yet.");
          missing.code = "jud/profile-missing";
          throw missing;
        }
        const prof = userSnap.data();
        if (!hasValidGpa(prof) && !isAdmin) {
          throw new Error("Please save your SSC and HSC GPA before starting an exam.");
        }
        const gpaSnapshot = hasValidGpa(prof)
          ? {
              ssc: prof.gpa.ssc,
              hsc: prof.gpa.hsc,
              gpaMarks: prof.gpa.gpaMarks,
              gpaMarksMilli: prof.gpa.gpaMarksMilli,
            }
          : null;

        tx.update(userRef, {
          attemptsStarted: true,
          lastExamId: exam.id,
        });

        tx.set(attemptRef, {
          examId: exam.id,
          examTitle: String(exam.title || "").slice(0, LIMITS.MAX_TITLE),
          examSubject: String(exam.subject || "").slice(0, LIMITS.MAX_SUBJECT),
          durationMinutes: Number(exam.durationMinutes || LIMITS.DEFAULT_DURATION_MIN),
          totalMarksMilli: marks.totalMarksMilli,
          marksPerQuestionMilli: marks.marksPerQuestionMilli,
          negativeMarkingMilli: marks.negativeMarkingMilli,
          uid: user.uid,
          name: sanitizeName(prof?.name || user.displayName || user.email),
          email: user.email,
          gpaSnapshot,
          status: "in_progress",
          shuffleSeed,
          order,
          optionMap,
          answers: {},
          marked: [],
          timeSpentPerQuestion: {},
          tabSwitchCount: 0,
          deviceInfo: getDeviceInfo(),
          startedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      })
    );

  const localBefore = Date.now();
  try {
    await runTx();
  } catch (err) {
    if (err?.code === "jud/profile-missing") {
      cacheClear(`profile_${user.uid}`);
      await syncUserProfile(user);
      await runTx();
    } else {
      throw err;
    }
  }

  let snap;
  try {
    snap = await getDocFromServer(attemptRef);
  } catch {
    snap = await fsRun(OperationType.GET, path, () => getDoc(attemptRef));
  }
  const data = snap.data();
  const startedMs = toMillis(data?.startedAt);
  if (startedMs) {
    setClockOffset(startedMs - Math.round((localBefore + Date.now()) / 2));
  }

  const cachedProf = sessionCacheGet(`profile_${user.uid}`, PROFILE_CACHE_TTL_MS);
  if (cachedProf) {
    sessionCacheSet(`profile_${user.uid}`, { ...cachedProf, attemptsStarted: true, lastExamId: exam.id });
  }
  cacheClear(`user_attempts_${user.uid}`);
  return { id: snap.id, ...data };
}

/**
 * Refreshes the server clock offset when resuming an in-progress attempt on a new tab/device.
 * Intended to run in the background so resuming never stalls the UI.
 */
export async function syncServerClockOnResume(examId, uid, attemptId = `${examId}_${uid}`) {
  const attemptRef = doc(db, "attempts", attemptId);
  const localBefore = Date.now();
  try {
    await updateDoc(attemptRef, { updatedAt: serverTimestamp() });
    const snap = await getDocFromServer(attemptRef);
    const updatedMs = toMillis(snap.data()?.updatedAt);
    if (updatedMs) {
      setClockOffset(updatedMs - Math.round((localBefore + Date.now()) / 2));
    }
  } catch {
    // Offline or past grace window — caller handles gracefully
  }
}

/** Saves in-progress attempt state (debounced by caller). */
export async function saveAttemptProgress(examId, uid, patch) {
  const path = `attempts/${examId}_${uid}`;
  await fsRun(OperationType.UPDATE, path, () =>
    updateDoc(doc(db, "attempts", `${examId}_${uid}`), {
      answers: patch.answers,
      marked: patch.marked,
      timeSpentPerQuestion: patch.timeSpentPerQuestion,
      tabSwitchCount: patch.tabSwitchCount,
      updatedAt: serverTimestamp(),
    })
  );
}

/**
 * Transitions an attempt from in_progress to submitted (immutable afterwards).
 */
export async function submitAttempt(examId, uid, { answers, marked, timeSpentPerQuestion, tabSwitchCount, timeTakenSeconds, autoSubmitted, lateSubmit }, attemptId = `${examId}_${uid}`) {
  const path = `attempts/${attemptId}`;
  await fsRun(OperationType.UPDATE, path, () =>
    updateDoc(doc(db, "attempts", attemptId), {
      answers, marked, timeSpentPerQuestion, tabSwitchCount,
      timeTakenSeconds: Math.min(LIMITS.MAX_TIME_SPENT, Math.max(0, Math.floor(timeTakenSeconds))),
      autoSubmitted: Boolean(autoSubmitted), lateSubmit: Boolean(lateSubmit),
      status: "submitted", submittedAt: serverTimestamp(), updatedAt: serverTimestamp(),
    })
  );
  // Retake IDs are unique; create a marker Rules can validate against this exact submitted attempt.
  await ensureSubmittedExamKeyAccess(examId, uid, attemptId);
  cacheClear(`user_attempts_${uid}`);
}

/** Grants answer-key reads only after the submitted attempt is verified. */
export async function ensureSubmittedExamKeyAccess(examId, uid, attemptId) {
  const attempt = await getAttempt(examId, uid, attemptId);
  if (!attempt || attempt.uid !== uid || attempt.examId !== examId || attempt.status !== "submitted") {
    throw new Error("Answer keys are available only after your own exam attempt has been submitted.");
  }
  // Admins can read protected keys directly under the admin Rules branch;
  // do not try to write a marker under another student's user document.
  if (auth?.currentUser?.uid !== uid) return true;
  const markerPath = `users/${uid}/submittedExams/${examId}`;
  await fsRun(OperationType.WRITE, markerPath, () =>
    setDoc(doc(db, "users", uid, "submittedExams", examId), { uid, examId, attemptId, submittedAt: serverTimestamp() })
  );
  return true;
}
/**
 * Writes the one-time grading payload onto a submitted attempt.
 * Rules enforce that answers stay unchanged and gradedAt can only be written once by students.
 */
export async function saveAttemptGradeOnce(examId, uid, gradePayload, attemptId = `${examId}_${uid}`) {
  const path = `attempts/${attemptId}`;
  await fsRun(OperationType.UPDATE, path, () =>
    updateDoc(doc(db, "attempts", attemptId), {
      ...gradePayload,
      gradedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  cacheClear(`user_attempts_${uid}`);
}

/**
 * Admin recalculation/verification write (can update an already-graded attempt and set verified).
 */
export async function adminSaveVerifiedGrade(examId, uid, gradePayload, leaderboardPayload, attemptId = `${examId}_${uid}`) {
  const batch = writeBatch(db);
  batch.update(doc(db, "attempts", attemptId), {
    ...gradePayload,
    verified: true,
    gradedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db, "leaderboard", examId, "entries", uid), {
    ...leaderboardPayload,
    name: sanitizeName(leaderboardPayload.name),
    photoURL: sanitizeHttpUrl(leaderboardPayload.photoURL) || null,
    submittedAt: toFirestoreTimestamp(leaderboardPayload.submittedAt),
    verified: true,
    gradedAt: serverTimestamp(),
    attemptCount: 1,
    bestAttemptNumber: 1,
    bestAttemptId: attemptId,
    lastAttemptId: attemptId,
  });
  await fsRun(OperationType.WRITE, `attempts/${attemptId}`, () => batch.commit());
  cacheClear(`user_attempts_${uid}`);
  cacheClear(`lb_${examId}`);
  cacheClear("admin_data");
}

/**
 * Creates the student's one-time leaderboard entry after grading.
 */
export async function createLeaderboardEntryOnce(examId, uid, entry, attemptId = `${examId}_${uid}`, bestAttemptId = attemptId) {
  const path = `leaderboard/${examId}/entries/${uid}`;
  const ref = doc(db, "leaderboard", examId, "entries", uid);
  await fsRun(OperationType.WRITE, path, () => runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    const previous = snap.exists() ? snap.data() : null;
    const oldScore = previous ? Number(previous.totalScoreMilli || 0) : -1;
    const newScore = Number(entry.totalScoreMilli || 0);
    const better = !previous || newScore > oldScore || (newScore === oldScore && Number(entry.timeTakenSeconds || 0) < Number(previous.timeTakenSeconds || Infinity));
    const best = better ? entry : previous;
    const nextCount = Math.max(Number(previous?.attemptCount || 1), Number(entry.attemptCount || 1));
    const nextBestAttemptId = better ? bestAttemptId : (previous.bestAttemptId || `${examId}_${uid}`);
    if (previous && nextCount <= Number(previous.attemptCount || 1) &&
        nextBestAttemptId === previous.bestAttemptId && attemptId === previous.lastAttemptId && !better) return;
    tx.set(ref, {
      uid, examId, name: sanitizeName(best.name || entry.name),
      photoURL: sanitizeHttpUrl(best.photoURL || entry.photoURL) || null,
      examMarksMilli: best.examMarksMilli, totalMarksMilli: best.totalMarksMilli,
      gpaMarksMilli: best.gpaMarksMilli, totalScoreMilli: best.totalScoreMilli,
      maxTotalMilli: best.maxTotalMilli, correct: best.correct, wrong: best.wrong,
      skipped: best.skipped, timeTakenSeconds: best.timeTakenSeconds,
      verified: Boolean(best.verified), submittedAt: toFirestoreTimestamp(best.submittedAt),
      gradedAt: serverTimestamp(), attemptCount: nextCount,
      bestAttemptNumber: better ? Number(entry.bestAttemptNumber || 1) : Number(previous.bestAttemptNumber || 1),
      bestAttemptId: nextBestAttemptId,
      lastAttemptId: attemptId,
    });
  }));
  cacheClear(`lb_${examId}`);
}

/**
 * Fetches leaderboard entries for a single exam, ranked deterministically:
 * totalScoreMilli desc -> timeTakenSeconds asc -> submittedAt asc.
 */
export async function getExamLeaderboard(examId, useCache = true) {
  const cacheKey = `lb_${examId}`;
  if (useCache) {
    const cached = sessionCacheGet(cacheKey, 45000);
    if (cached) return cached;
  }
  const path = `leaderboard/${examId}/entries`;
  const snap = await fsRun(OperationType.LIST, path, () =>
    getDocs(
      query(
        collection(db, "leaderboard", examId, "entries"),
        where("totalScoreMilli", ">=", 0),
        orderBy("totalScoreMilli", "desc"),
        limit(100)
      )
    )
  );
  const list = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => {
      const scoreDiff = Number(b.totalScoreMilli || 0) - Number(a.totalScoreMilli || 0);
      if (scoreDiff !== 0) return scoreDiff;
      const timeDiff = Number(a.timeTakenSeconds || 0) - Number(b.timeTakenSeconds || 0);
      if (timeDiff !== 0) return timeDiff;
      return toMillis(a.submittedAt) - toMillis(b.submittedAt);
    });
  sessionCacheSet(cacheKey, list);
  return list;
}

/**
 * Resets a student's attempt (deletes attempt and any matching leaderboard entry). Admin only.
 */
export async function resetStudentAttempt(examId, uid) {
  const attemptId = `${examId}_${uid}`;
  const batch = writeBatch(db);
  batch.delete(doc(db, "attempts", attemptId));
  batch.delete(doc(db, "leaderboard", examId, "entries", uid));
  await fsRun(OperationType.DELETE, `attempts/${attemptId}`, () => batch.commit());
  cacheClear(`user_attempts_${uid}`);
  cacheClear(`lb_${examId}`);
  cacheClear("admin_data");
}

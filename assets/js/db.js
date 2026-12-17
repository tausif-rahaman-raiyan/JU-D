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
import { ADMIN_EMAIL, OperationType, db, handleFirestoreError } from "./firebase-init.js";
import {
  cacheClear,
  cacheGet,
  cacheSet,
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
  sanitizeHttpUrl,
  sanitizeName,
  sanitizeRepoQuestionsPath,
  toMillis,
} from "./utils.js";

const LOGIN_TOUCH_TTL_MS = 10 * 60 * 1000;
const PROFILE_CACHE_TTL_MS = 3 * 60 * 1000;
const EXAMS_CACHE_TTL_MS = 90 * 1000;
const QUESTIONS_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_KEY_BUNDLE_BYTES = 700 * 1000;

/** @type {Map<string, Promise<Array<object>>>} */
const repoFetchInFlight = new Map();

async function fsRun(operationType, path, fn) {
  try {
    return await fn();
  } catch (error) {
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

  const cached = sessionCacheGet(cacheKey, PROFILE_CACHE_TTL_MS);
  if (cached && cached.email === user.email) {
    if (shouldTouchLogin(user.uid)) {
      updateDoc(ref, { lastLoginAt: serverTimestamp() }).catch(() => {});
    }
    return cached;
  }

  const snap = await fsRun(OperationType.GET, path, () => getDoc(ref));
  const isAdmin = user.email === ADMIN_EMAIL && user.emailVerified === true;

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
}

/** @param {string} uid */
export async function getUserProfile(uid) {
  const path = `users/${uid}`;
  const snap = await fsRun(OperationType.GET, path, () => getDoc(doc(db, "users", uid)));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

/**
 * Saves the student's SSC/HSC GPA (editable by student only before attemptsStarted is true).
 * @param {string} uid
 * @param {{ ssc:number, hsc:number, gpaMarks:number, gpaMarksMilli:number }} calc
 */
export async function saveStudentGpa(uid, calc) {
  const path = `users/${uid}`;
  const gpa = {
    ssc: calc.ssc,
    hsc: calc.hsc,
    gpaMarks: calc.gpaMarks,
    gpaMarksMilli: calc.gpaMarksMilli,
    savedAt: serverTimestamp(),
  };
  await fsRun(OperationType.UPDATE, path, () => updateDoc(doc(db, "users", uid), { gpa }));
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
  return saveStudentGpa(uid, calc);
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
  return onSnapshot(
    q,
    (snap) => {
      const list = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
      sessionCacheSet("published_exams", list);
      onData(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        if (onError) onError(wrapped);
      }
    }
  );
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
 * Fetches questions from a static JSON file committed under data/exams/<id>.json.
 * @param {string} examId
 * @param {string} safePath
 * @param {number} [versionMs=0]
 * @param {string} [defaultSubject=""]
 * @param {boolean} [useCache=true]
 */
async function fetchRepoQuestions(examId, safePath, versionMs = 0, defaultSubject = "", useCache = true) {
  const ver = versionMs ? String(Math.floor(versionMs)) : "0";
  const cacheKey = `exam_q_${examId}_${ver}`;
  if (useCache) {
    const cached = sessionCacheGet(cacheKey, QUESTIONS_CACHE_TTL_MS);
    if (Array.isArray(cached) && cached.length) return cached;
  }

  const flightKey = `${safePath}?v=${ver}`;
  if (useCache && repoFetchInFlight.has(flightKey)) {
    return repoFetchInFlight.get(flightKey);
  }

  const url = `./${safePath}${versionMs ? `?v=${encodeURIComponent(ver)}` : ""}`;
  const promise = (async () => {
    const resp = await fetch(url, {
      credentials: "same-origin",
      cache: useCache ? "default" : "no-store",
    });
    if (!resp.ok) {
      if (resp.status === 404) {
        throw new Error(
          `Question file not found at ${safePath}. Upload it to your GitHub repository and wait about a minute for GitHub Pages to deploy, then reload.`
        );
      }
      throw new Error(`Could not load question file from ${safePath} (HTTP ${resp.status}).`);
    }
    const payload = await resp.json();
    const rawList = Array.isArray(payload) ? payload : Array.isArray(payload?.questions) ? payload.questions : null;
    if (!rawList) {
      throw new Error(`Question file at ${safePath} does not contain a valid "questions" array.`);
    }
    const subjectFallback = defaultSubject || (typeof payload?.exam?.subject === "string" ? payload.exam.subject : "");
    const normalized = normalizePublicQuestions(rawList, subjectFallback);
    if (normalized.length) {
      sessionCacheSet(cacheKey, normalized);
    }
    return normalized;
  })();

  repoFetchInFlight.set(flightKey, promise);
  try {
    return await promise;
  } finally {
    repoFetchInFlight.delete(flightKey);
  }
}

/**
 * Starts downloading a repo-hosted exam's static JSON file in the background
 * (used to overlap the fetch with Firebase auth initialization).
 * @param {any} exam
 */
export function prefetchRepoQuestions(exam) {
  if (!exam || exam.questionSource !== "repo" || !isValidDocId(exam.id)) return;
  const safePath = sanitizeRepoQuestionsPath(exam.questionsPath || `data/exams/${exam.id}.json`);
  if (!safePath) return;
  fetchRepoQuestions(exam.id, safePath, toMillis(exam.updatedAt), exam.subject || "", true).catch(() => {});
}

/**
 * Loads public questions for an exam — from GitHub Pages static JSON when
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
    return fetchRepoQuestions(examId, safePath, toMillis(exam.updatedAt), exam.subject || "", useCache);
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
  const payload = {
    title: meta.title.trim().slice(0, LIMITS.MAX_TITLE),
    description: (meta.description || "").trim().slice(0, LIMITS.MAX_DESC),
    subject: meta.subject,
    questionSource: isRepo ? "repo" : "firestore",
    questionsPath,
    durationMinutes: meta.durationMinutes,
    totalQuestions,
    marksPerQuestionMilli: meta.marksPerQuestionMilli,
    marksPerQuestion: meta.marksPerQuestionMilli / 1000,
    negativeMarkingMilli: meta.negativeMarkingMilli,
    negativeMarking: meta.negativeMarkingMilli / 1000,
    totalMarksMilli,
    totalMarks: totalMarksMilli / 1000,
    shuffleQuestions: Boolean(meta.shuffleQuestions),
    shuffleOptions: Boolean(meta.shuffleOptions),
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
    await fsRun(OperationType.UPDATE, examPath, () => updateDoc(examRef, payload));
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
          order: i + j,
        });
      });
      await fsRun(OperationType.WRITE, `exams/${id}/questions`, () => batch.commit());
    }
  }

  cacheClear("published_exams");
  cacheClear(`exam_${id}`);
  cacheClear(`exam_q_${id}`);
  return id;
}

/** @param {string} examId @param {'draft'|'published'|'archived'} status */
export async function setExamStatus(examId, status) {
  await fsRun(OperationType.UPDATE, `exams/${examId}`, () =>
    updateDoc(doc(db, "exams", examId), { status, updatedAt: serverTimestamp() })
  );
  cacheClear("published_exams");
  cacheClear(`exam_${examId}`);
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
export async function getAttempt(examId, uid) {
  const attemptId = `${examId}_${uid}`;
  const path = `attempts/${attemptId}`;
  const snap = await fsRun(OperationType.GET, path, () => getDoc(doc(db, "attempts", attemptId)));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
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
  const attemptId = `${exam.id}_${user.uid}`;
  const attemptRef = doc(db, "attempts", attemptId);
  const userRef = doc(db, "users", user.uid);
  const path = `attempts/${attemptId}`;
  const marks = getExamMarks(exam);

  const localBefore = Date.now();
  await fsRun(OperationType.WRITE, path, () =>
    runTransaction(db, async (tx) => {
      const [attemptSnap, userSnap] = await Promise.all([tx.get(attemptRef), tx.get(userRef)]);
      if (attemptSnap.exists()) {
        throw new Error("Attempt already exists; refreshing to resume.");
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
export async function syncServerClockOnResume(examId, uid) {
  const attemptRef = doc(db, "attempts", `${examId}_${uid}`);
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
export async function submitAttempt(examId, uid, { answers, marked, timeSpentPerQuestion, tabSwitchCount, timeTakenSeconds, autoSubmitted, lateSubmit }) {
  const path = `attempts/${examId}_${uid}`;
  await fsRun(OperationType.UPDATE, path, () =>
    updateDoc(doc(db, "attempts", `${examId}_${uid}`), {
      answers,
      marked,
      timeSpentPerQuestion,
      tabSwitchCount,
      timeTakenSeconds: Math.min(LIMITS.MAX_TIME_SPENT, Math.max(0, Math.floor(timeTakenSeconds))),
      autoSubmitted: Boolean(autoSubmitted),
      lateSubmit: Boolean(lateSubmit),
      status: "submitted",
      submittedAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    })
  );
  cacheClear(`user_attempts_${uid}`);
}

/**
 * Writes the one-time grading payload onto a submitted attempt.
 * Rules enforce that answers stay unchanged and gradedAt can only be written once by students.
 */
export async function saveAttemptGradeOnce(examId, uid, gradePayload) {
  const path = `attempts/${examId}_${uid}`;
  await fsRun(OperationType.UPDATE, path, () =>
    updateDoc(doc(db, "attempts", `${examId}_${uid}`), {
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
export async function adminSaveVerifiedGrade(examId, uid, gradePayload, leaderboardPayload) {
  const batch = writeBatch(db);
  batch.update(doc(db, "attempts", `${examId}_${uid}`), {
    ...gradePayload,
    verified: true,
    gradedAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(doc(db, "leaderboard", examId, "entries", uid), {
    ...leaderboardPayload,
    photoURL: sanitizeHttpUrl(leaderboardPayload.photoURL) || null,
    submittedAt: leaderboardPayload.submittedAt || serverTimestamp(),
    verified: true,
    gradedAt: serverTimestamp(),
  });
  await fsRun(OperationType.WRITE, `attempts/${examId}_${uid}`, () => batch.commit());
  cacheClear(`user_attempts_${uid}`);
  cacheClear(`lb_${examId}`);
}

/**
 * Creates the student's one-time leaderboard entry after grading.
 */
export async function createLeaderboardEntryOnce(examId, uid, entry) {
  const path = `leaderboard/${examId}/entries/${uid}`;
  const ref = doc(db, "leaderboard", examId, "entries", uid);
  await fsRun(OperationType.CREATE, path, () =>
    setDoc(ref, {
      uid,
      examId,
      name: sanitizeName(entry.name),
      photoURL: sanitizeHttpUrl(entry.photoURL) || null,
      examMarksMilli: entry.examMarksMilli,
      totalMarksMilli: entry.totalMarksMilli,
      gpaMarksMilli: entry.gpaMarksMilli,
      totalScoreMilli: entry.totalScoreMilli,
      maxTotalMilli: entry.maxTotalMilli,
      correct: entry.correct,
      wrong: entry.wrong,
      skipped: entry.skipped,
      timeTakenSeconds: entry.timeTakenSeconds,
      verified: Boolean(entry.verified),
      submittedAt: entry.submittedAt || serverTimestamp(),
      gradedAt: serverTimestamp(),
    })
  );
  cacheClear(`lb_${examId}`);
}

/**
 * Fetches leaderboard entries for a single exam, ranked deterministically:
 * totalScoreMilli desc -> timeTakenSeconds asc -> submittedAt asc.
 */
export async function getExamLeaderboard(examId, useCache = true) {
  const cacheKey = `lb_${examId}`;
  if (useCache) {
    const cached = cacheGet(cacheKey, 45000);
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
  cacheSet(cacheKey, list);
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
}

/**
 * Firestore data access layer. Every call routes failures through handleFirestoreError
 * with accurate OperationType and path metadata, bounds list queries with limit(),
 * and performs secondary sorting client-side so queries succeed immediately without
 * waiting on composite index creation (while firestore.indexes.json stays synced).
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
import { cacheGet, cacheSet, setClockOffset } from "./state.js";
import {
  LIMITS,
  getDeviceInfo,
  getExamMarks,
  hasValidGpa,
  sanitizeHttpUrl,
  sanitizeName,
  toMillis,
} from "./utils.js";

async function fsRun(operationType, path, fn) {
  try {
    return await fn();
  } catch (error) {
    handleFirestoreError(error, operationType, path);
  }
}

/**
 * Ensures the user profile document exists and updates lastLoginAt.
 * Role is derived purely for display; security rules always enforce admin via token email.
 * @param {import('firebase/auth').User} user
 */
export async function syncUserProfile(user) {
  const path = `users/${user.uid}`;
  const ref = doc(db, "users", user.uid);
  const snap = await fsRun(OperationType.GET, path, () => getDoc(ref));
  const isAdmin = user.email === ADMIN_EMAIL && user.emailVerified === true;
  const safePhoto = sanitizeHttpUrl(user.photoURL);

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
    return { id: user.uid, ...payload };
  }

  const data = snap.data();
  const patch = { lastLoginAt: serverTimestamp() };
  if (safePhoto && data.photoURL !== safePhoto) {
    patch.photoURL = safePhoto;
  }
  if (user.displayName && data.name !== sanitizeName(user.displayName) && !data.attemptsStarted) {
    patch.name = sanitizeName(user.displayName);
  }
  await fsRun(OperationType.UPDATE, path, () => updateDoc(ref, patch));
  return { id: user.uid, ...data, ...patch };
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

/** Lists published exams once (cached for 60s). */
export async function listPublishedExams(useCache = true) {
  if (useCache) {
    const cached = cacheGet("published_exams", 60000);
    if (cached) return cached;
  }
  const snap = await fsRun(OperationType.LIST, "exams", () =>
    getDocs(query(collection(db, "exams"), where("status", "==", "published"), limit(100)))
  );
  const list = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
  cacheSet("published_exams", list);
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

/** @param {string} examId */
export async function getExam(examId) {
  const path = `exams/${examId}`;
  const snap = await fsRun(OperationType.GET, path, () => getDoc(doc(db, "exams", examId)));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}

/** @param {string} examId */
export async function getExamQuestions(examId) {
  const path = `exams/${examId}/questions`;
  const snap = await fsRun(OperationType.LIST, path, () =>
    getDocs(query(collection(db, "exams", examId, "questions"), orderBy("order"), limit(LIMITS.MAX_QUESTIONS)))
  );
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

/**
 * Fetches restricted answer keys (only allowed for admin or verified student after submission).
 * @param {string} examId
 * @returns {Promise<Map<string, { answer: string, explanation: string }>>}
 */
export async function getExamKeys(examId) {
  const path = `examKeys/${examId}/answers`;
  const snap = await fsRun(OperationType.LIST, path, () =>
    getDocs(query(collection(db, "examKeys", examId, "answers"), limit(LIMITS.MAX_QUESTIONS)))
  );
  const map = new Map();
  snap.docs.forEach((d) => map.set(d.id, d.data()));
  return map;
}

/**
 * Creates or updates an exam and its questions/answer keys in batches safely under 500 writes.
 * @param {object} meta
 * @param {Array<object>} questions
 * @param {string|null} editingId
 */
export async function saveExamWithQuestions(meta, questions, editingId = null) {
  const id = editingId || `exam-${crypto.randomUUID()}`;
  const examRef = doc(db, "exams", id);
  const examPath = `exams/${id}`;

  const totalQuestions = questions.length;
  const totalMarksMilli = totalQuestions * meta.marksPerQuestionMilli;
  const payload = {
    title: meta.title.trim().slice(0, LIMITS.MAX_TITLE),
    description: (meta.description || "").trim().slice(0, LIMITS.MAX_DESC),
    subject: meta.subject,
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
    instructions: (meta.instructions || []).slice(0, LIMITS.MAX_INSTRUCTIONS).map((s) => String(s).trim().slice(0, LIMITS.MAX_INSTRUCTION_LEN)).filter(Boolean),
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

  for (let i = 0; i < questions.length; i += 200) {
    const batch = writeBatch(db);
    questions.slice(i, i + 200).forEach((q, j) => {
      const qid = String(q.id).trim();
      const safeImage = sanitizeHttpUrl(q.image);
      const pub = {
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
      };
      batch.set(doc(db, "exams", id, "questions", qid), pub);
      batch.set(doc(db, "examKeys", id, "answers", qid), {
        answer: q.answer,
        explanation: String(q.explanation || "").trim().slice(0, LIMITS.MAX_EXPLANATION),
      });
    });
    await fsRun(OperationType.WRITE, `exams/${id}/questions`, () => batch.commit());
  }

  return id;
}

/** @param {string} examId @param {'draft'|'published'|'archived'} status */
export async function setExamStatus(examId, status) {
  await fsRun(OperationType.UPDATE, `exams/${examId}`, () =>
    updateDoc(doc(db, "exams", examId), { status, updatedAt: serverTimestamp() })
  );
}

/** Deletes an exam and its question/key subcollections (attempts keep questionsSnapshot). */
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
  await fsRun(OperationType.DELETE, `exams/${examId}`, () => deleteDoc(doc(db, "exams", examId)));
}

/** Duplicates an existing exam as a draft with all questions and keys copied. */
export async function duplicateExam(examId) {
  const [exam, questions, keys] = await Promise.all([
    getExam(examId),
    getExamQuestions(examId),
    getExamKeys(examId),
  ]);
  if (!exam) throw new Error("Exam not found.");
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

/** Lists all attempts belonging to a specific user (bounded at 100). */
export async function listUserAttempts(uid) {
  const snap = await fsRun(OperationType.LIST, "attempts", () =>
    getDocs(query(collection(db, "attempts"), where("uid", "==", uid), limit(100)))
  );
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => toMillis(b.submittedAt || b.startedAt) - toMillis(a.submittedAt || a.startedAt));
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
  return { id: snap.id, ...data };
}

/**
 * Refreshes the server clock offset when resuming an in-progress attempt on a new tab/device.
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
}

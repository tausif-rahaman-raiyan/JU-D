/**
 * Pure integer milli-mark grading engine.
 * Computes exact scores without floating-point drift (1.125 = 1125 milli-marks),
 * builds permanent questionsSnapshot entries for review even after exam edits/deletes,
 * and supports admin score recalculation & mismatch detection.
 */
import { LIMITS, OPTION_KEYS, getExamMarks } from "./utils.js";

/**
 * Resolves a stored answer to its canonical option key ("A"-"D").
 * Supports canonical keys and remains backwards-compatible with legacy "1"-"4" indices.
 * @param {unknown} rawAnswer
 * @param {readonly string[]} displayedOrder
 */
function resolveAnswerKey(rawAnswer, displayedOrder) {
  if (typeof rawAnswer !== "string") return null;
  const trimmed = rawAnswer.trim().toUpperCase();
  if (OPTION_KEYS.includes(trimmed)) return trimmed;
  if (/^[1-4]$/.test(trimmed)) {
    const idx = Number(trimmed) - 1;
    const mapped = Array.isArray(displayedOrder) ? displayedOrder[idx] : OPTION_KEYS[idx];
    return OPTION_KEYS.includes(mapped) ? mapped : null;
  }
  return null;
}

/**
 * Grades an attempt using exact integer milli-mark math.
 * @param {{
 *   attempt: any,
 *   questions: Array<any>,
 *   keys: Map<string, { answer: string, explanation?: string }> | Record<string, { answer: string, explanation?: string }>,
 *   exam?: any,
 * }} params
 */
export function gradeAttempt({ attempt, questions = [], keys = new Map(), exam = null }) {
  const order = Array.isArray(attempt?.order) && attempt.order.length
    ? attempt.order.map(String)
    : questions.map((q) => String(q.id));

  const fallbackMarks = getExamMarks(exam || { totalQuestions: order.length });
  const marksPerQuestionMilli = Number.isInteger(attempt?.marksPerQuestionMilli)
    ? attempt.marksPerQuestionMilli
    : fallbackMarks.marksPerQuestionMilli;
  const negativeMarkingMilli = Number.isInteger(attempt?.negativeMarkingMilli)
    ? attempt.negativeMarkingMilli
    : fallbackMarks.negativeMarkingMilli;
  const totalMarksMilli = Number.isInteger(attempt?.totalMarksMilli)
    ? attempt.totalMarksMilli
    : order.length * marksPerQuestionMilli;

  const qMap = new Map(questions.map((q) => [String(q.id), q]));
  const prevSnapMap = new Map(
    (Array.isArray(attempt?.questionsSnapshot) ? attempt.questionsSnapshot : []).map((s) => [String(s.id), s])
  );
  const readKey = (qid) => (keys instanceof Map ? keys.get(qid) : keys?.[qid]) || null;

  let correct = 0;
  let wrong = 0;
  let skipped = 0;
  /** @type {Record<string, { correct: boolean }>} */
  const results = {};
  /** @type {Record<string, { total: number, correct: number, wrong: number, skipped: number }>} */
  const subjectBreakdown = {};
  const questionsSnapshot = [];

  for (const qid of order) {
    const q = qMap.get(qid);
    const k = readKey(qid);
    const prev = prevSnapMap.get(qid);

    const rawDisplay = attempt?.optionMap?.[qid];
    const displayedOrder =
      Array.isArray(rawDisplay) && rawDisplay.length === 4 && rawDisplay.every((c) => OPTION_KEYS.includes(c))
        ? rawDisplay
        : [...OPTION_KEYS];

    const userAnswer = resolveAnswerKey(attempt?.answers?.[qid], displayedOrder);
    const deletedAfterStart = !q || !k;

    const correctAnswer = k?.answer && OPTION_KEYS.includes(String(k.answer).toUpperCase())
      ? String(k.answer).toUpperCase()
      : prev?.correctAnswer && OPTION_KEYS.includes(String(prev.correctAnswer).toUpperCase())
        ? String(prev.correctAnswer).toUpperCase()
        : null;

    const subject = String(
      q?.subject || prev?.subject || exam?.subject || attempt?.examSubject || "General"
    ).slice(0, LIMITS.MAX_SUBJECT);

    if (!subjectBreakdown[subject]) {
      subjectBreakdown[subject] = { total: 0, correct: 0, wrong: 0, skipped: 0 };
    }
    subjectBreakdown[subject].total += 1;

    let isCorrect = false;
    if (!correctAnswer || !userAnswer) {
      skipped += 1;
      subjectBreakdown[subject].skipped += 1;
    } else if (userAnswer === correctAnswer) {
      isCorrect = true;
      correct += 1;
      subjectBreakdown[subject].correct += 1;
    } else {
      wrong += 1;
      subjectBreakdown[subject].wrong += 1;
    }

    results[qid] = { correct: isCorrect };

    const optionsInOrder = q
      ? displayedOrder.map((key) => ({ key, text: String(q.options?.[key] ?? "") }))
      : Array.isArray(prev?.optionsInOrder)
        ? prev.optionsInOrder
        : displayedOrder.map((key) => ({ key, text: "" }));

    const snapItem = {
      id: qid,
      question: q ? String(q.question || "") : String(prev?.question || "Question removed after exam started."),
      image: q ? q.image || null : prev?.image || null,
      subject,
      optionsInOrder,
      correctAnswer,
      userAnswer,
      isCorrect,
      explanation: k ? String(k.explanation || "") : String(prev?.explanation || ""),
    };
    if (deletedAfterStart) {
      snapItem.deletedAfterStart = true;
    }
    questionsSnapshot.push(snapItem);
  }

  const rawExamMilli = correct * marksPerQuestionMilli - wrong * negativeMarkingMilli;
  const examMarksMilli = Math.max(0, rawExamMilli);

  const rawGpaMilli = Number.isInteger(attempt?.gpaSnapshot?.gpaMarksMilli)
    ? attempt.gpaSnapshot.gpaMarksMilli
    : Math.round(Number(attempt?.gpaSnapshot?.gpaMarks || 0) * 1000);
  const gpaMarksMilli = Math.max(0, Math.min(LIMITS.MAX_GPA_MILLI, rawGpaMilli));

  const totalScoreMilli = examMarksMilli + gpaMarksMilli;
  const maxTotalMilli = totalMarksMilli + LIMITS.MAX_GPA_MILLI;
  const attempted = correct + wrong;
  const accuracy = attempted > 0 ? Math.round((correct * 1000) / attempted) / 10 : 0;

  return {
    correct,
    wrong,
    skipped,
    rawExamMilli,
    examMarksMilli,
    gpaMarksMilli,
    totalScoreMilli,
    maxTotalMilli,
    accuracy,
    results,
    subjectBreakdown,
    questionsSnapshot,
    verified: false,
    scoreMismatch: false,
  };
}

/**
 * Builds the leaderboard entry document matching Firestore security rules.
 * @param {any} attempt
 * @param {ReturnType<typeof gradeAttempt>} grade
 * @param {string|null} [photoURL=null]
 */
export function buildLeaderboardPayload(attempt, grade, photoURL = null) {
  const totalMarksMilli = Math.max(0, grade.maxTotalMilli - LIMITS.MAX_GPA_MILLI);
  return {
    uid: attempt.uid,
    examId: attempt.examId,
    name: attempt.name || "Student",
    photoURL: photoURL || null,
    examMarksMilli: grade.examMarksMilli,
    totalMarksMilli,
    gpaMarksMilli: grade.gpaMarksMilli,
    totalScoreMilli: grade.totalScoreMilli,
    maxTotalMilli: grade.maxTotalMilli,
    correct: grade.correct,
    wrong: grade.wrong,
    skipped: grade.skipped,
    timeTakenSeconds: Math.min(LIMITS.MAX_TIME_SPENT, Math.max(0, Math.floor(Number(attempt.timeTakenSeconds || 0)))),
    verified: Boolean(grade.verified),
    submittedAt: attempt.submittedAt || null,
  };
}

/**
 * Returns true when an already-graded attempt disagrees with a fresh recalculation.
 * @param {any} attempt
 * @param {ReturnType<typeof gradeAttempt>} fresh
 */
export function hasScoreMismatch(attempt, fresh) {
  if (!attempt || !attempt.gradedAt) return false;
  return (
    attempt.examMarksMilli !== fresh.examMarksMilli ||
    attempt.gpaMarksMilli !== fresh.gpaMarksMilli ||
    attempt.totalScoreMilli !== fresh.totalScoreMilli ||
    attempt.correct !== fresh.correct ||
    attempt.wrong !== fresh.wrong ||
    attempt.skipped !== fresh.skipped
  );
}
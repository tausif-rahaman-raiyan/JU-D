/**
 * Firebase Rules Unit Tests (run against the Firebase Emulator Suite when installed).
 * Covers the Dirty Dozen security scenarios defined in security_spec.md.
 */
import { readFileSync } from "node:fs";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  Timestamp,
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";

const ADMIN_EMAIL = "tausifrahamanraiyan6565@gmail.com";
const PROJECT_ID = "ju-d-rules-test";

function validExam(status = "published") {
  return {
    title: "JU-D Test 1",
    description: "Sample",
    subject: "Botany",
    durationMinutes: 50,
    totalQuestions: 2,
    marksPerQuestionMilli: 1125,
    marksPerQuestion: 1.125,
    negativeMarkingMilli: 250,
    negativeMarking: 0.25,
    totalMarksMilli: 2250,
    totalMarks: 2.25,
    shuffleQuestions: true,
    shuffleOptions: true,
    status,
    instructions: ["Rule 1"],
    startAt: null,
    endAt: null,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function validGpa(ssc = 5, hsc = 5) {
  const raw = Math.round(ssc * 100) * 75 + Math.round(hsc * 100) * 125;
  const cents = Math.round(raw / 100);
  return { ssc, hsc, gpaMarks: cents / 100, gpaMarksMilli: cents * 10, savedAt: serverTimestamp() };
}

export async function runRulesTests() {
  const env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: readFileSync("firestore.rules", "utf8"),
      host: "127.0.0.1",
      port: 8080,
    },
  });

  try {
    const anon = env.unauthenticatedContext().firestore();
    const unverifiedAdmin = env.authenticatedContext("fakeAdmin", {
      email: ADMIN_EMAIL,
      email_verified: false,
    }).firestore();
    const admin = env.authenticatedContext("admin1", {
      email: ADMIN_EMAIL,
      email_verified: true,
    }).firestore();
    const alice = env.authenticatedContext("alice", {
      email: "alice@example.com",
      email_verified: true,
    }).firestore();
    const bob = env.authenticatedContext("bob", {
      email: "bob@example.com",
      email_verified: true,
    }).firestore();

    // 1. Unauthenticated / unverified admin denied
    await assertFails(getDocs(query(collection(anon, "exams"), where("status", "==", "published"), limit(10))));
    await assertFails(setDoc(doc(unverifiedAdmin, "exams", "e0"), validExam("published")));

    // 2. Role self-escalation & shadow fields denied
    await assertFails(setDoc(doc(alice, "users", "alice"), {
      name: "Alice", email: "alice@example.com", role: "admin",
      attemptsStarted: false, createdAt: serverTimestamp(), lastLoginAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(alice, "users", "alice"), {
      name: "Alice", email: "alice@example.com", role: "student", isAdmin: true,
      attemptsStarted: false, createdAt: serverTimestamp(), lastLoginAt: serverTimestamp(),
    }));

    // Valid user creation + GPA
    await assertSucceeds(setDoc(doc(alice, "users", "alice"), {
      name: "Alice", email: "alice@example.com", role: "student",
      attemptsStarted: false, createdAt: serverTimestamp(), lastLoginAt: serverTimestamp(),
    }));
    // 6. Invalid GPA math/range denied
    await assertFails(updateDoc(doc(alice, "users", "alice"), {
      gpa: { ssc: 4, hsc: 4, gpaMarks: 10, gpaMarksMilli: 10000, savedAt: serverTimestamp() },
    }));
    await assertSucceeds(updateDoc(doc(alice, "users", "alice"), { gpa: validGpa(5, 4.8) }));

    // 4. Cross-user PII read/list denied
    await assertFails(getDoc(doc(bob, "users", "alice")));
    await assertFails(getDocs(query(collection(bob, "users"), limit(10))));

    // Admin creates published + draft + repo-hosted exam, questions, keys
    await assertSucceeds(setDoc(doc(admin, "exams", "e1"), validExam("published")));
    await assertSucceeds(setDoc(doc(admin, "exams", "eDraft"), validExam("draft")));
    await assertSucceeds(setDoc(doc(admin, "exams", "eRepo"), {
      ...validExam("published"),
      questionSource: "repo",
      questionsPath: "data/exams/eRepo.json",
    }));
    // 13. Path traversal, external URL, or missing questionsPath in repo mode denied
    await assertFails(setDoc(doc(admin, "exams", "eBad1"), {
      ...validExam("draft"),
      questionSource: "repo",
      questionsPath: "../../etc/passwd",
    }));
    await assertFails(setDoc(doc(admin, "exams", "eBad2"), {
      ...validExam("draft"),
      questionSource: "repo",
      questionsPath: "https://evil.com/eBad2.json",
    }));
    await assertFails(setDoc(doc(admin, "exams", "eBad3"), {
      ...validExam("draft"),
      questionSource: "repo",
      questionsPath: null,
    }));

    await assertSucceeds(setDoc(doc(admin, "exams", "e1", "questions", "q1"), {
      id: "q1", question: "Q1?", options: { A: "1", B: "2", C: "3", D: "4" },
      subject: "Botany", image: null, order: 0,
    }));
    await assertSucceeds(setDoc(doc(admin, "examKeys", "e1", "answers", "q1"), {
      answer: "A", explanation: "Because",
    }));
    // 14. ExamKeyBundle validation
    await assertFails(setDoc(doc(admin, "examKeys", "e1"), {
      answers: { q1: { answer: "A", explanation: "Because" } },
      count: 2,
      updatedAt: serverTimestamp(),
    }));
    await assertFails(setDoc(doc(admin, "examKeys", "e1"), {
      answers: {},
      count: 0,
      updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(setDoc(doc(admin, "examKeys", "e1"), {
      answers: { q1: { answer: "A", explanation: "Because" } },
      count: 1,
      updatedAt: serverTimestamp(),
    }));

    // 7 & 8. Draft exam, premature answer key (bundle + subcollection), and listing /examKeys denied
    await assertFails(getDoc(doc(alice, "exams", "eDraft")));
    await assertFails(getDoc(doc(alice, "examKeys", "e1")));
    await assertFails(getDocs(query(collection(alice, "examKeys"), limit(10))));
    await assertFails(getDoc(doc(alice, "examKeys", "e1", "answers", "q1")));

    // 9. Atomic attempt start + lock GPA
    const batch = writeBatch(alice);
    batch.update(doc(alice, "users", "alice"), { attemptsStarted: true, lastExamId: "e1" });
    batch.set(doc(alice, "attempts", "e1_alice"), {
      examId: "e1", examTitle: "JU-D Test 1", examSubject: "Botany",
      durationMinutes: 50, totalMarksMilli: 2250, marksPerQuestionMilli: 1125, negativeMarkingMilli: 250,
      uid: "alice", name: "Alice", email: "alice@example.com",
      gpaSnapshot: { ssc: 5, hsc: 4.8, gpaMarks: 9.75, gpaMarksMilli: 9750 },
      status: "in_progress", shuffleSeed: 123, order: ["q1"], optionMap: { q1: ["A", "B", "C", "D"] },
      answers: {}, marked: [], timeSpentPerQuestion: {}, tabSwitchCount: 0,
      deviceInfo: { ua: "test", platform: "linux", screen: "1920x1080" },
      startedAt: serverTimestamp(), updatedAt: serverTimestamp(),
    });
    await assertSucceeds(batch.commit());

    // 5. Locked GPA edit denied for student, allowed for admin
    await assertFails(updateDoc(doc(alice, "users", "alice"), { gpa: validGpa(5, 5) }));
    await assertSucceeds(updateDoc(doc(admin, "users", "alice"), { gpa: validGpa(5, 5) }));

    // 10. Monotonic tabSwitchCount enforced
    await assertSucceeds(updateDoc(doc(alice, "attempts", "e1_alice"), {
      answers: { q1: "A" }, tabSwitchCount: 2, updatedAt: serverTimestamp(),
    }));
    await assertFails(updateDoc(doc(alice, "attempts", "e1_alice"), {
      tabSwitchCount: 1, updatedAt: serverTimestamp(),
    }));

    // Submit & read key (bundle + subcollection; list still denied)
    await assertSucceeds(updateDoc(doc(alice, "attempts", "e1_alice"), {
      status: "submitted", timeTakenSeconds: 120, autoSubmitted: false, lateSubmit: false,
      submittedAt: serverTimestamp(), updatedAt: serverTimestamp(),
    }));
    await assertSucceeds(getDoc(doc(alice, "examKeys", "e1")));
    await assertFails(getDocs(query(collection(alice, "examKeys"), limit(10))));
    await assertSucceeds(getDoc(doc(alice, "examKeys", "e1", "answers", "q1")));

    // 11. Post-submit answer tamper denied; one-time grade allowed once
    await assertFails(updateDoc(doc(alice, "attempts", "e1_alice"), {
      answers: { q1: "B" }, updatedAt: serverTimestamp(),
    }));
    const grade = {
      correct: 1, wrong: 0, skipped: 0, rawExamMilli: 1125, examMarksMilli: 1125,
      gpaMarksMilli: 9750, totalScoreMilli: 10875, maxTotalMilli: 12250, accuracy: 100,
      results: { q1: { correct: true } }, subjectBreakdown: { Botany: { total: 1, correct: 1, wrong: 0, skipped: 0 } },
      questionsSnapshot: [{ id: "q1" }], verified: false, scoreMismatch: false,
      gradedAt: serverTimestamp(), updatedAt: serverTimestamp(),
    };
    await assertFails(updateDoc(doc(alice, "attempts", "e1_alice"), { ...grade, verified: true }));
    await assertSucceeds(updateDoc(doc(alice, "attempts", "e1_alice"), grade));
    await assertFails(updateDoc(doc(alice, "attempts", "e1_alice"), grade));

    // 12. Leaderboard forged verified/score denied; valid create-once allowed
    const lbBase = {
      uid: "alice", examId: "e1", name: "Alice", photoURL: null,
      examMarksMilli: 1125, totalMarksMilli: 2250, gpaMarksMilli: 9750,
      totalScoreMilli: 10875, maxTotalMilli: 12250, correct: 1, wrong: 0, skipped: 0,
      timeTakenSeconds: 120, verified: false,
      submittedAt: Timestamp.now(), gradedAt: serverTimestamp(),
    };
    await assertFails(setDoc(doc(alice, "leaderboard", "e1", "entries", "alice"), { ...lbBase, verified: true }));
    await assertFails(setDoc(doc(alice, "leaderboard", "e1", "entries", "alice"), { ...lbBase, totalScoreMilli: 12000 }));
    await assertSucceeds(setDoc(doc(alice, "leaderboard", "e1", "entries", "alice"), lbBase));
    await assertFails(updateDoc(doc(alice, "leaderboard", "e1", "entries", "alice"), { name: "Hacked" }));
  } finally {
    await env.cleanup();
  }
}

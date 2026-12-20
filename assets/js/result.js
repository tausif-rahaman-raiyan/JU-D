/**
 * Result & Question Review page (result.html).
 * Completes one-time client-side grading if the attempt was submitted without finishing grading,
 * animates the score ring out of 100 (Exam /90 + GPA /10), shows subject-wise breakdown,
 * fetches live rank, exports JSON/PDF, and supports admin review & score verification.
 */
import {
  adminSaveVerifiedGrade,
  createLeaderboardEntryOnce,
  getAttempt,
  listUserAttempts,
  getExam,
  getExamKeys,
  ensureSubmittedExamKeyAccess,
  getExamLeaderboard,
  getExamQuestions,
  saveAttemptGradeOnce,
} from "./db.js?v=20261217-submitted-key-marker-v2";
import { buildLeaderboardPayload, gradeAttempt, hasScoreMismatch } from "./grading.js";
import { performSignOut, watchAuth } from "./guard.js";
import {
  createEmptyState,
  icon,
  openModal,
  renderHeader,
  renderReviewSection,
  setButtonLoading,
  toast,
} from "./ui.js?v=20261220-theme-view-transition-v2";
import {
  $,
  LIMITS,
  downloadFile,
  el,
  formatDateTime,
  formatDuration,
  formatError,
  formatMilli,
  getGradeLabel,
  isValidDocId,
} from "./utils.js?v=20261217-uppercase-am-pm";

const SVG_NS = "http://www.w3.org/2000/svg";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatAttemptDateTime(value) {
  let date = value;
  if (value && typeof value.toDate === "function") date = value.toDate();
  else if (value && typeof value.toMillis === "function") date = new Date(value.toMillis());
  else if (typeof value === "number") date = new Date(value < 1e12 ? value * 1000 : value);
  else if (typeof value === "string") date = new Date(value);
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return "Date unavailable";
  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit", month: "short", year: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true,
  }).format(date).replace(/(am|pm)/gi, (part) => part.toUpperCase()).replace(",", " ·");
}

function loadCachedQuestions(examId) {
  try {
    const raw = sessionStorage.getItem(`jud_exam_q_${examId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function clearPendingBackup(attemptId) {
  try {
    localStorage.removeItem(`jud_pending_grade_${attemptId}`);
  } catch {
    // ignore
  }
}

function downloadBackup(attempt) {
  const payload = {
    exportedAt: new Date().toISOString(),
    attemptId: attempt.id,
    examId: attempt.examId,
    examTitle: attempt.examTitle,
    uid: attempt.uid,
    name: attempt.name,
    status: attempt.status,
    answers: attempt.answers || {},
    marked: attempt.marked || [],
    timeSpentPerQuestion: attempt.timeSpentPerQuestion || {},
    timeTakenSeconds: attempt.timeTakenSeconds || 0,
    tabSwitchCount: attempt.tabSwitchCount || 0,
    gpaSnapshot: attempt.gpaSnapshot || null,
    examMarksMilli: attempt.examMarksMilli,
    gpaMarksMilli: attempt.gpaMarksMilli,
    totalScoreMilli: attempt.totalScoreMilli,
    maxTotalMilli: attempt.maxTotalMilli,
    correct: attempt.correct,
    wrong: attempt.wrong,
    skipped: attempt.skipped,
    accuracy: attempt.accuracy,
    subjectBreakdown: attempt.subjectBreakdown || {},
    questionsSnapshot: attempt.questionsSnapshot || [],
  };
  downloadFile(
    `result-${attempt.examId}-${attempt.uid.slice(0, 8)}.json`,
    JSON.stringify(payload, null, 2),
    "application/json"
  );
}

function buildQuestionReviewSnapshot(attempt, questions, keys, exam) {
  const questionMap = new Map((questions || []).map((q) => [String(q.id), q]));
  const readKey = (qid) => (keys instanceof Map ? keys.get(qid) : keys?.[qid]) || null;
  const order = Array.isArray(attempt.order) && attempt.order.length
    ? attempt.order.map(String)
    : (questions || []).map((q) => String(q.id));
  return order.map((qid) => {
    const q = questionMap.get(qid) || {};
    const key = readKey(qid) || {};
    const displayOrder = Array.isArray(attempt.optionMap?.[qid]) ? attempt.optionMap[qid] : ["A", "B", "C", "D"];
    const rawAnswer = attempt.answers?.[qid];
    let userAnswer = typeof rawAnswer === "string" ? rawAnswer.trim().toUpperCase() : null;
    if (userAnswer && !["A", "B", "C", "D"].includes(userAnswer) && /^[1-4]$/.test(userAnswer)) {
      userAnswer = displayOrder[Number(userAnswer) - 1] || null;
    }
    if (!["A", "B", "C", "D"].includes(userAnswer)) userAnswer = null;
    const correctAnswer = ["A", "B", "C", "D"].includes(String(key.answer || "").toUpperCase())
      ? String(key.answer).toUpperCase()
      : null;
    return {
      id: qid,
      question: q.question || "This question is no longer available in the question bank.",
      subject: q.subject || exam?.subject || attempt.examSubject || "",
      image: q.image || null,
      optionsInOrder: displayOrder.map((canonicalKey) => ({
        key: canonicalKey,
        text: q.options?.[canonicalKey] || "",
      })),
      userAnswer,
      correctAnswer,
      isCorrect: Boolean(userAnswer && correctAnswer && userAnswer === correctAnswer),
      explanation: key.explanation || "",
      deletedAfterStart: !questionMap.has(qid),
    };
  });
}

function buildScoreRing(percent, displayTargetText, maxLabel) {
  const radius = 64;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(0, Math.min(100, percent));

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 156 156");
  svg.setAttribute("aria-hidden", "true");

  const track = document.createElementNS(SVG_NS, "circle");
  track.setAttribute("cx", "78");
  track.setAttribute("cy", "78");
  track.setAttribute("r", String(radius));
  track.setAttribute("fill", "none");
  track.setAttribute("stroke", "rgba(255,255,255,0.22)");
  track.setAttribute("stroke-width", "12");

  const fill = document.createElementNS(SVG_NS, "circle");
  fill.setAttribute("cx", "78");
  fill.setAttribute("cy", "78");
  fill.setAttribute("r", String(radius));
  fill.setAttribute("fill", "none");
  fill.setAttribute("stroke", "#FFFFFF");
  fill.setAttribute("stroke-width", "12");
  fill.setAttribute("stroke-linecap", "round");
  fill.setAttribute("stroke-dasharray", String(circumference));
  fill.setAttribute("stroke-dashoffset", String(circumference));

  svg.append(track, fill);

  const valNode = el("span", { class: "score-ring-value", text: "0" });
  const wrap = el(
    "div",
    { class: "score-ring-wrap" },
    svg,
    el(
      "div",
      { class: "score-ring-center" },
      valNode,
      el("span", { class: "score-ring-max", text: `/ ${maxLabel}` })
    )
  );

  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const targetOffset = circumference * (1 - clamped / 100);
  const targetNum = Number(displayTargetText);

  if (reduced || !Number.isFinite(targetNum)) {
    fill.setAttribute("stroke-dashoffset", String(targetOffset));
    valNode.textContent = displayTargetText;
  } else {
    const start = performance.now();
    const dur = 700;
    const step = (now) => {
      const t = Math.min(1, (now - start) / dur);
      const eased = 1 - Math.pow(1 - t, 3);
      fill.setAttribute("stroke-dashoffset", String(circumference - (circumference - targetOffset) * eased));
      valNode.textContent = t < 1 ? (targetNum * eased).toFixed(targetNum % 1 === 0 ? 0 : 2) : displayTargetText;
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  return wrap;
}

function renderSubjectBreakdown(breakdown) {
  const entries = Object.entries(breakdown || {});
  if (!entries.length) return null;

  const rows = entries
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([subject, stats]) => {
      const total = Number(stats.total || 0);
      const correct = Number(stats.correct || 0);
      const wrong = Number(stats.wrong || 0);
      const skipped = Number(stats.skipped || 0);
      const pct = total > 0 ? Math.round((correct / total) * 100) : 0;
      const fillCls = pct >= 70 ? "progress-fill success" : pct >= 40 ? "progress-fill warning" : "progress-fill danger";

      return el(
        "div",
        { class: "subject-bar-row" },
        el(
          "div",
          { class: "row-between text-sm" },
          el("strong", { text: subject }),
          el("span", {
            class: "mono text-xs muted tnum",
            text: `${correct}/${total} correct · ${wrong} wrong · ${skipped} skipped (${pct}%)`,
          })
        ),
        el("div", { class: "progress" }, el("div", { class: fillCls, style: { width: `${pct}%` } }))
      );
    });

  return el(
    "section",
    { class: "card stack-4" },
    el("h2", { text: "Subject-wise Breakdown" }),
    el("div", { class: "subject-bars" }, ...rows)
  );
}

async function syncLeaderboardFromHistory(attempt, targetUid, user) {
  const history = await listUserAttempts(targetUid).catch(() => []);
  const submitted = (Array.isArray(history) ? history : [])
    .filter((item) => item.examId === attempt.examId && item.status === "submitted");
  if (!submitted.some((item) => item.id === attempt.id)) submitted.push(attempt);
  const scored = submitted.filter((item) => typeof item.totalScoreMilli === "number");
  if (!scored.length) return;
  const chronological = [...submitted].sort((x, y) =>
    Number(x.startedAt?.toMillis?.() || x.startedAt || 0) - Number(y.startedAt?.toMillis?.() || y.startedAt || 0)
  );
  scored.sort((x, y) => Number(y.totalScoreMilli || 0) - Number(x.totalScoreMilli || 0) ||
    Number(x.timeTakenSeconds || 0) - Number(y.timeTakenSeconds || 0));
  const best = scored[0];
  const bestNumber = Math.max(1, chronological.findIndex((item) => item.id === best.id) + 1);
  const grade = {
    examMarksMilli: best.examMarksMilli, totalMarksMilli: best.totalMarksMilli,
    gpaMarksMilli: best.gpaMarksMilli, totalScoreMilli: best.totalScoreMilli,
    maxTotalMilli: best.maxTotalMilli, correct: best.correct, wrong: best.wrong, skipped: best.skipped,
  };
  const payload = buildLeaderboardPayload(best, grade, targetUid === user.uid ? user.photoURL : null, targetUid === user.uid ? user.avatarDataUrl : null);
  payload.attemptCount = Math.max(1, submitted.length);
  payload.bestAttemptNumber = bestNumber;
  const gradedChronological = chronological.filter((item) => typeof item.totalScoreMilli === "number" && item.gradedAt);
  const latest = gradedChronological[gradedChronological.length - 1] || attempt;
  await createLeaderboardEntryOnce(attempt.examId, targetUid, payload, latest.id || attempt.id, best.id || attempt.id);
}

async function finishGradingWithRetry({ attempt, examId, targetUid, user, isAdmin }) {
  // Fetch protected answer keys only after submission, then calculate locally.
  await ensureSubmittedExamKeyAccess(examId, targetUid, attempt.id);
  const [exam, keys] = await Promise.all([
    getExam(examId).catch(() => null),
    getExamKeys(examId),
  ]);
  const remoteQuestions = await getExamQuestions(examId, exam).catch(() => []);
  const questions = remoteQuestions.length ? remoteQuestions : loadCachedQuestions(examId) || [];
  const grade = gradeAttempt({ attempt, questions, keys, exam });
  const questionsSnapshot = buildQuestionReviewSnapshot(attempt, questions, keys, exam);
  const gradedAttempt = { ...attempt, ...grade, questionsSnapshot, gradedAt: new Date() };
  const lbPayload = buildLeaderboardPayload(
    attempt,
    grade,
    targetUid === user.uid ? user.photoURL : null,
    targetUid === user.uid ? user.avatarDataUrl : null
  );

  // Persist the grade before treating the attempt as completed. Previously this
  // ran in a detached background task, so the home page could remain at
  // "Pending grade" even after the result screen had displayed a calculated score.
  let lastErr = null;
  for (let i = 0; i < 3; i += 1) {
    try {
      if (isAdmin) {
        await adminSaveVerifiedGrade(examId, targetUid, { ...grade, verified: true }, lbPayload, attempt.id);
      } else {
        await saveAttemptGradeOnce(examId, targetUid, grade, attempt.id);
      }
      clearPendingBackup(attempt.id);
      const syncBanner = $("syncErrorBanner");
      if (syncBanner) syncBanner.hidden = true;

      // Leaderboard synchronization is separate from grading: a leaderboard
      // sync failure must never turn a successfully saved grade back to pending.
      try {
        await syncLeaderboardFromHistory({ ...attempt, ...grade, status: "submitted", gradedAt: new Date() }, targetUid, user);
      } catch {
        // The saved result remains valid; leaderboard can be synchronized on the next result visit.
      }
      return gradedAttempt;
    } catch (err) {
      lastErr = err;
      if (i < 2) await sleep(1000 * Math.pow(2, i));
    }
  }

  renderSyncError(
    `Your answers are safely submitted, but Firebase could not save the grade: ${formatError(lastErr)}`,
    attempt,
    async () => {
      try {
        const retried = await finishGradingWithRetry({ attempt, examId, targetUid, user, isAdmin });
        renderGradedResult({ attempt: retried, isAdmin, viewingOther: targetUid !== user.uid, user });
      } catch (err) {
        renderSyncError(`Could not save the grade: ${formatError(err)}`, attempt, () =>
          finishGradingWithRetry({ attempt, examId, targetUid, user, isAdmin })
        );
      }
    }
  );
  throw lastErr || new Error("Grade could not be saved.");

  return gradedAttempt;
}

function renderSyncError(message, attempt, onRetry) {
  const banner = $("syncErrorBanner");
  banner.replaceChildren(
    el("span", { text: message }),
    el(
      "div",
      { class: "row", style: { gap: "8px" } },
      el("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        text: "Download backup JSON",
        onClick: () => downloadBackup(attempt),
      }),
      el("button", {
        type: "button",
        class: "btn btn-primary btn-sm",
        text: "Retry grading",
        onClick: onRetry,
      })
    )
  );
  banner.hidden = false;
}

function renderGradedResult({ attempt, isAdmin, viewingOther, user, questionsSnapshot = null }) {
  const root = $("resultRoot");
  const totalScoreMilli = Number(attempt.totalScoreMilli || 0);
  const maxTotalMilli = Number(attempt.maxTotalMilli || Number(attempt.totalMarksMilli || 90000) + LIMITS.MAX_GPA_MILLI);
  const examMarksMilli = Number(attempt.examMarksMilli || 0);
  const examMaxMilli = Math.max(0, maxTotalMilli - LIMITS.MAX_GPA_MILLI);
  const gpaMarksMilli = Number(attempt.gpaMarksMilli || 0);
  const pct = maxTotalMilli > 0 ? (totalScoreMilli / maxTotalMilli) * 100 : 0;

  const totalText = formatMilli(totalScoreMilli, totalScoreMilli % 1000 === 0 ? 0 : 2);
  const maxText = formatMilli(maxTotalMilli);
  document.title = `${attempt.examTitle || "Result"} — JU-D Exam Portal`;

  const statusChips = [];
  if (attempt.scoreMismatch) {
    statusChips.push(el("span", { class: "chip-static chip-danger", text: "Score mismatch flagged" }));
  } else if (attempt.verified) {
    statusChips.push(el("span", { class: "chip-static chip-success", text: "Verified score" }));
  } else {
    statusChips.push(el("span", { class: "chip-static", text: "Provisional score" }));
  }
  if (attempt.examSubject) {
    statusChips.push(el("span", { class: "chip-static", text: attempt.examSubject }));
  }
  if (attempt.lateSubmit) {
    statusChips.push(el("span", { class: "chip-static chip-warning", text: "Late submit" }));
  }
  if (attempt.autoSubmitted) {
    statusChips.push(el("span", { class: "chip-static chip-warning", text: "Auto-submitted" }));
  }
  if (isAdmin && Number(attempt.tabSwitchCount || 0) > 0) {
    statusChips.push(
      el("span", {
        class: Number(attempt.tabSwitchCount) > 3 ? "chip-static chip-danger" : "chip-static chip-warning",
        text: `Tab switches: ${attempt.tabSwitchCount}`,
      })
    );
  }

  const gpaNote = attempt.gpaSnapshot
    ? `SSC ${Number(attempt.gpaSnapshot.ssc).toFixed(2)} · HSC ${Number(attempt.gpaSnapshot.hsc).toFixed(2)}`
    : "No GPA attached";

  const hero = el(
    "section",
    { class: "score-hero" },
    buildScoreRing(pct, totalText, maxText),
    el(
      "div",
      { class: "stack-2" },
      el("div", { class: "row-wrap", style: { gap: "8px" } }, ...statusChips),
      el("h1", { text: attempt.examTitle || attempt.examId }),
      el("p", {
        class: "muted text-sm",
        text: `${getGradeLabel(pct)} (${pct.toFixed(1)}%) · Submitted ${formatDateTime(attempt.submittedAt)}`,
      }),
      viewingOther
        ? el("p", {
            class: "text-xs",
            style: { color: "rgba(255,255,255,0.92)" },
            text: `Student: ${attempt.name || "Unknown"} (${attempt.email || attempt.uid})`,
          })
        : null,
      el(
        "div",
        { class: "score-split" },
        el(
          "div",
          { class: "score-split-item" },
          el("strong", { text: `${formatMilli(examMarksMilli, 2)} / ${formatMilli(examMaxMilli)}` }),
          el("span", { text: "Exam marks" })
        ),
        el(
          "div",
          { class: "score-split-item" },
          el("strong", { text: `${formatMilli(gpaMarksMilli, 2)} / 10` }),
          el("span", { text: `GPA marks (${gpaNote})` })
        ),
        el(
          "div",
          { class: "score-split-item" },
          el("strong", { text: `${formatMilli(totalScoreMilli, 2)} / ${maxText}` }),
          el("span", { text: "Total score" })
        )
      )
    )
  );

  const actions = [
    el(
      "a",
      { href: `./leaderboard.html?exam=${encodeURIComponent(attempt.examId)}`, class: "btn btn-primary btn-sm" },
      icon("trophy", 15),
      el("span", { text: "View leaderboard" })
    ),
    el(
      "button",
      {
        type: "button",
        class: "btn btn-secondary btn-sm",
        onClick: () => downloadBackup(attempt),
      },
      icon("download", 15),
      el("span", { text: "Download JSON" })
    ),
    el(
      "button",
      {
        type: "button",
        class: "btn btn-secondary btn-sm",
        onClick: () => window.print(),
      },
      icon("printer", 15),
      el("span", { text: "Print / Save PDF" })
    ),
    el("a", { href: viewingOther ? "./admin.html" : "./history.html", class: "btn btn-ghost btn-sm", text: viewingOther ? "Back to Admin" : "My History" }),
  ];

  if (isAdmin) {
    const verifyBtn = el(
      "button",
      {
        type: "button",
        class: "btn btn-secondary btn-sm",
        onClick: async () => {
          setButtonLoading(verifyBtn, true);
          try {
            const [exam, keys] = await Promise.all([
              getExam(attempt.examId, false).catch(() => null),
              getExamKeys(attempt.examId),
            ]);
            const questions = await getExamQuestions(attempt.examId, exam, false).catch(() => []);
            const fresh = gradeAttempt({ attempt, questions, keys, exam });
            const mismatch = hasScoreMismatch(attempt, fresh);
            const verifiedGrade = { ...fresh, verified: true, scoreMismatch: mismatch };
            const lbPayload = buildLeaderboardPayload(
              attempt,
              verifiedGrade,
              attempt.uid === user.uid ? user.photoURL : null,
              attempt.uid === user.uid ? user.avatarDataUrl : null
            );
            await adminSaveVerifiedGrade(attempt.examId, attempt.uid, verifiedGrade, lbPayload);
            toast(
              mismatch ? "Recalculated: mismatch detected and corrected." : "Recalculated: score verified with no mismatch.",
              mismatch ? "warning" : "success"
            );
            renderGradedResult({
              attempt: { ...attempt, ...verifiedGrade, gradedAt: new Date() },
              isAdmin,
              viewingOther,
              user,
            });
          } catch (err) {
            toast(formatError(err), "danger");
          } finally {
            setButtonLoading(verifyBtn, false);
          }
        },
      },
      icon("refresh", 15),
      el("span", { class: "btn-label", text: "Recalculate & verify" })
    );
    actions.splice(1, 0, verifyBtn);
  }

  const rankValue = el("strong", { text: "—" });
  const tiles = el(
    "section",
    { class: "stat-tiles" },
    el("div", { class: "stat-tile success" }, el("span", { text: "Correct" }), el("strong", { text: String(attempt.correct || 0) })),
    el("div", { class: "stat-tile danger" }, el("span", { text: "Wrong" }), el("strong", { text: String(attempt.wrong || 0) })),
    el("div", { class: "stat-tile" }, el("span", { text: "Skipped" }), el("strong", { text: String(attempt.skipped || 0) })),
    el("div", { class: "stat-tile" }, el("span", { text: "Accuracy" }), el("strong", { text: `${Number(attempt.accuracy || 0).toFixed(1)}%` })),
    el("div", { class: "stat-tile" }, el("span", { text: "Time taken" }), el("strong", { text: formatDuration(attempt.timeTakenSeconds || 0) })),
    el("div", { class: "stat-tile" }, el("span", { text: "Rank" }), rankValue)
  );

  const reviewHost = el("section");
  const reviewSnapshot = Array.isArray(questionsSnapshot) && questionsSnapshot.length
    ? questionsSnapshot
    : Array.isArray(attempt.questionsSnapshot) ? attempt.questionsSnapshot : [];
  if (reviewSnapshot.length) {
    renderReviewSection(reviewHost, reviewSnapshot, attempt.marked || []);
  } else {
    reviewHost.append(
      el("div", {
        class: "banner banner-info",
        text: "The question bank or answer key could not be loaded, so the full question review is temporarily unavailable. Your submitted answers and score summary remain saved.",
      })
    );
  }

  root.replaceChildren(
    hero,
    el("div", { class: "row-wrap no-print" }, ...actions),
    tiles,
    renderSubjectBreakdown(attempt.subjectBreakdown),
    reviewHost
  );

  getExamLeaderboard(attempt.examId)
    .then((rows) => {
      const idx = rows.findIndex((r) => r.uid === attempt.uid);
      rankValue.textContent = idx >= 0 ? `#${idx + 1} / ${rows.length}` : "—";
    })
    .catch(() => {
      rankValue.textContent = "—";
    });
}

let loadingCardRendered = false;

function renderResultLoadingCard(root) {
  if (loadingCardRendered) return;
  loadingCardRendered = true;
  root.replaceChildren(
    el(
      "div",
      { class: "card row", style: { justifyContent: "center", paddingBlock: "48px" } },
      el("div", { class: "spinner", "aria-hidden": "true" }),
      el("span", { class: "muted", text: "Loading attempt result..." })
    )
  );
}

async function boot({ user, isAdmin, profile, profilePromise }) {
  if (!profile && profilePromise) profile = await profilePromise;
  user.avatarDataUrl = profile?.avatarDataUrl || null;
  user.gpa = profile?.gpa || null;
  renderHeader($("siteHeader"), {
    user,
    isAdmin,
    active: "result",
    onSignOut: performSignOut,
  });

  const params = new URLSearchParams(location.search);
  const examId = (params.get("exam") || "").trim();
  const requestedUid = (params.get("uid") || "").trim();
  const requestedAttemptId = (params.get("attempt") || "").trim();
  const targetUid = requestedUid || user.uid;
  const viewingOther = targetUid !== user.uid;
  const homeHref = isAdmin ? "./index.html?view=student" : "./index.html";

  if (viewingOther && !isAdmin) {
    location.replace("./index.html");
    return;
  }

  const root = $("resultRoot");
  if (!isValidDocId(examId) || !isValidDocId(targetUid)) {
    loadingCardRendered = false;
    root.replaceChildren(
      createEmptyState({
        title: "Invalid result link",
        description: "Check the URL or open a completed attempt from your history.",
        action: el("a", { href: "./history.html", class: "btn btn-primary btn-sm", text: "Go to History" }),
      })
    );
    return;
  }

  renderResultLoadingCard(root);

  try {
    let attempt = requestedAttemptId ? await getAttempt(examId, targetUid, requestedAttemptId) : null;
    if (!requestedAttemptId) {
      const allExamAttempts = (await listUserAttempts(targetUid)).filter((item) => item.examId === examId);
      const records = allExamAttempts.filter((item) => item.status === "submitted");
      const attemptNumberFor = (record) => {
        const index = allExamAttempts.findIndex((item) => item.id === record.id);
        return index >= 0 ? allExamAttempts.length - index : 1;
      };
      if (records.length > 1) {
        const list = el("div", { class: "stack-2 attempt-choice-list" }, ...records.map((record) => {
          const date = formatAttemptDateTime(record.submittedAt || record.startedAt);
          const score = typeof record.totalScoreMilli === "number"
            ? `${formatMilli(record.totalScoreMilli, 2)} / ${formatMilli(record.maxTotalMilli || record.totalMarksMilli || 0, 2)}`
            : "Grading pending";
          return el("button", {
            type: "button",
            class: "btn btn-secondary attempt-choice",
            style: { width: "100%", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "16px", textAlign: "left", padding: "14px 16px" },
            onClick: () => location.replace("./result.html?exam=" + encodeURIComponent(examId) + (requestedUid ? "&uid=" + encodeURIComponent(targetUid) : "") + "&attempt=" + encodeURIComponent(record.id)),
          },
            el("span", { class: "attempt-choice-label", style: { display: "flex", alignItems: "baseline", flexWrap: "wrap", columnGap: "18px", rowGap: "6px", minWidth: "0" } },
              el("strong", { text: `Attempt ${attemptNumberFor(record)}` }),
              el("span", { class: "text-xs muted attempt-choice-date", style: { display: "inline-block", marginInlineStart: "14px" }, text: date })
            ),
            el("span", { class: "mono text-xs", style: { whiteSpace: "nowrap" }, text: score })
          );
        }));
        openModal({ title: "Choose an attempt", subtitle: `Found ${records.length} submitted records for this exam. Select which result to view.`, content: list, size: "lg" });
        loadingCardRendered = false;
        root.replaceChildren(el("div", { class: "card stack-2" }, el("h2", { text: "Select a result" }), el("p", { class: "muted text-sm", text: "Choose an attempt from the selection window to open its detailed result." })));
        return;
      }
      attempt = records[0] || await getAttempt(examId, targetUid);
    }
    loadingCardRendered = false;
    if (!attempt) {
      root.replaceChildren(
        createEmptyState({
          title: "Attempt not found",
          description: "No saved submission exists for this exam and account.",
          action: el("a", { href: homeHref, class: "btn btn-primary btn-sm", text: "Back to exams" }),
        })
      );
      return;
    }

    if (attempt.status === "in_progress") {
      if (!viewingOther) {
        location.replace(`./exam.html?exam=${encodeURIComponent(examId)}`);
        return;
      }
      const answered = Object.keys(attempt.answers || {}).filter((k) => Boolean(attempt.answers[k])).length;
      root.replaceChildren(
        el(
          "div",
          { class: "card stack-4" },
          el("div", { class: "row-between" }, el("h1", { text: attempt.examTitle || examId }), el("span", { class: "chip-static chip-warning", text: "In progress" })),
          el("p", { class: "muted text-sm", text: `Student: ${attempt.name || "Unknown"} (${attempt.email || attempt.uid})` }),
          el("p", { class: "text-sm", text: `Started: ${formatDateTime(attempt.startedAt)} · Answered: ${answered}/${(attempt.order || []).length} · Tab switches: ${attempt.tabSwitchCount || 0}` }),
          el("div", { class: "row-wrap" }, el("a", { href: "./admin.html", class: "btn btn-secondary btn-sm", text: "Back to Admin" }))
        )
      );
      return;
    }

    if (attempt.gradedAt) {
      syncLeaderboardFromHistory(attempt, targetUid, user).catch(() => {});
      $("syncErrorBanner").hidden = true;
      const [exam, keys] = await Promise.all([
        getExam(examId).catch(() => null),
        getExamKeys(examId).catch(() => new Map()),
      ]);
      const questions = await getExamQuestions(examId, exam).catch(() => loadCachedQuestions(examId) || []);
      const questionsSnapshot = buildQuestionReviewSnapshot(attempt, questions, keys, exam);
      renderGradedResult({ attempt, isAdmin, viewingOther, user, questionsSnapshot });
      return;
    }

    const runGrade = async () => {
      $("syncErrorBanner").hidden = true;
      root.replaceChildren(
        el(
          "div",
          { class: "card row", style: { justifyContent: "center", paddingBlock: "48px" } },
          el("div", { class: "spinner", "aria-hidden": "true" }),
          el("span", { class: "muted", text: "Checking answers and calculating your score..." })
        )
      );
      try {
        const graded = await finishGradingWithRetry({ attempt, examId, targetUid, user, isAdmin });
        renderGradedResult({ attempt: graded, isAdmin, viewingOther, user });
      } catch (err) {
        renderSyncError(
          `Your answers are safely submitted, but grading could not finish yet: ${formatError(err)}`,
          attempt,
          runGrade
        );
        root.replaceChildren(
          el(
            "div",
            { class: "card stack-3" },
            el("h2", { text: "Submission received — grading pending" }),
            el("p", {
              class: "muted text-sm",
              text: "Your attempt was locked and saved to Firebase. Click Retry grading above or download a backup JSON copy.",
            })
          )
        );
      }
    };

    await runGrade();
  } catch (err) {
    loadingCardRendered = false;
    root.replaceChildren(
      createEmptyState({
        title: "Could not load result",
        description: formatError(err),
        action: el("a", { href: homeHref, class: "btn btn-primary btn-sm", text: "Back to exams" }),
      })
    );
  }
}

watchAuth({
  mode: "student",
  onHint: (hint) => {
    renderHeader($("siteHeader"), {
      user: hint,
      isAdmin: hint.isAdmin,
      active: "result",
      onSignOut: performSignOut,
    });
    renderResultLoadingCard($("resultRoot"));
  },
  onReady: boot,
});

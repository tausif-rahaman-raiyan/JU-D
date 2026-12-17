/**
 * Exam room controller (exam.html).
 * Features: pre-start confirmation gate, mandatory GPA check, atomic one-attempt creation,
 * server-clock-anchored timer, single-tab lock, debounced autosave (1.5s + flush on nav/hide/submit),
 * option strike-through, font-size controls, keyboard shortcuts, tab-switch warning,
 * late-submit reconciliation (preserving last saved answers past grace window), and grading kickoff.
 */
import {
  adminSaveVerifiedGrade,
  createAttemptAtomic,
  createLeaderboardEntryOnce,
  getAttempt,
  getExam,
  getExamKeys,
  getExamQuestions,
  saveAttemptGradeOnce,
  saveAttemptProgress,
  saveStudentGpa,
  submitAttempt,
  syncServerClockOnResume,
} from "./db.js";
import { buildLeaderboardPayload, gradeAttempt } from "./grading.js";
import { performSignOut, watchAuth } from "./guard.js";
import { createQuestionPalette } from "./palette.js";
import { buildAttemptOrder, generateSeed } from "./shuffle.js";
import { getClockOffset } from "./state.js";
import { createExamTimer } from "./timer.js";
import {
  confirmModal,
  icon,
  openGpaModal,
  openModal,
  renderHeader,
  setButtonLoading,
  toast,
} from "./ui.js";
import {
  $,
  LIMITS,
  debounce,
  el,
  extractInnerError,
  formatError,
  formatMilli,
  formatTimer,
  getExamMarks,
  getExamWindowState,
  hasValidGpa,
  isValidDocId,
  sanitizeHttpUrl,
  toMillis,
} from "./utils.js";

const FONT_SCALES = ["0.9", "1", "1.15"];

const state = {
  user: null,
  profile: null,
  isAdmin: false,
  examId: "",
  exam: null,
  questions: [],
  qMap: new Map(),
  attempt: null,
  order: [],
  optionMap: {},
  answers: {},
  lastSavedAnswers: {},
  marked: new Set(),
  visited: new Set(),
  struck: new Set(), // `${qid}:${key}` local only
  timeSpent: {},
  tabSwitchCount: 0,
  currentIndex: 0,
  questionEnteredAt: 0,
  running: false,
  submitting: false,
  saveRetries: 0,
  retryTimer: null,
  saveBlocked: false,
  lastSwitchAt: 0,
  timer: null,
  palette: null,
  channel: null,
  tabId: `tab-${Math.random().toString(36).slice(2, 10)}`,
  tabLocked: false,
};

function showError(title, message) {
  $("examStartShell").hidden = true;
  $("examRunnerShell").hidden = true;
  $("examErrorShell").hidden = false;
  $("examErrorTitle").textContent = title;
  $("examErrorMsg").textContent = message;
  if (state.user) {
    renderHeader($("errorHeader"), {
      user: state.user,
      isAdmin: state.isAdmin,
      active: "exam",
      onSignOut: performSignOut,
    });
  }
}

function setSaveStatus(kind, label) {
  const node = $("saveStatus");
  if (!node) return;
  node.dataset.state = kind;
  const iconName =
    kind === "saved" ? "checkCircle" : kind === "saving" ? "refresh" : kind === "offline" ? "cloudOff" : "alert";
  node.replaceChildren(icon(iconName, 14), el("span", { text: label }));
}

function showSubmitBanner(message, showRetry = false) {
  const banner = $("submitErrorBanner");
  if (!banner) return;
  const children = [el("span", { text: message })];
  if (showRetry) {
    children.push(
      el("button", {
        type: "button",
        class: "btn btn-secondary btn-sm",
        text: "Retry save",
        onClick: () => {
          state.saveRetries = 0;
          state.saveBlocked = false;
          banner.hidden = true;
          flushSaveNow();
        },
      })
    );
  }
  banner.replaceChildren(...children);
  banner.hidden = false;
}

function hideSubmitBanner() {
  const banner = $("submitErrorBanner");
  if (banner) banner.hidden = true;
}

function cacheQuestionsLocally(examId, questions) {
  try {
    sessionStorage.setItem(`jud_exam_q_${examId}`, JSON.stringify(questions));
  } catch {
    // ignore storage quota errors
  }
}

function accumulateCurrentQuestionTime() {
  if (!state.running || !state.questionEnteredAt) return;
  const qid = state.order[state.currentIndex];
  if (!qid) return;
  const deltaSec = Math.floor((Date.now() - state.questionEnteredAt) / 1000);
  if (deltaSec > 0) {
    const prev = Number(state.timeSpent[qid] || 0);
    state.timeSpent[qid] = Math.min(LIMITS.MAX_TIME_SPENT, prev + deltaSec);
    state.questionEnteredAt = Date.now();
  }
}

async function performSave() {
  if (!state.running || state.submitting || state.saveBlocked || !state.attempt) return;
  clearTimeout(state.retryTimer);
  accumulateCurrentQuestionTime();

  const snapshotAnswers = { ...state.answers };
  const snapshotMarked = Array.from(state.marked);
  const snapshotTime = { ...state.timeSpent };
  const snapshotTabs = state.tabSwitchCount;

  setSaveStatus("saving", "Saving...");
  try {
    await saveAttemptProgress(state.examId, state.user.uid, {
      answers: snapshotAnswers,
      marked: snapshotMarked,
      timeSpentPerQuestion: snapshotTime,
      tabSwitchCount: snapshotTabs,
    });
    state.lastSavedAnswers = snapshotAnswers;
    state.saveRetries = 0;
    setSaveStatus("saved", "Saved");
    hideSubmitBanner();
  } catch (err) {
    const inner = extractInnerError(err);
    const permanent =
      inner.includes("Missing or insufficient permissions") || inner.includes("Quota exceeded");
    if (permanent) {
      state.saveBlocked = true;
      setSaveStatus("error", "Save paused");
      showSubmitBanner(formatError(err), false);
      return;
    }
    state.saveRetries += 1;
    if (state.saveRetries > 5) {
      setSaveStatus("offline", "Sync paused");
      showSubmitBanner(
        "Answers could not sync after several retries. Your selections stay in this tab — check your connection and retry.",
        true
      );
      return;
    }
    setSaveStatus("offline", navigator.onLine ? "Retrying..." : "Offline — will retry");
    const delay = Math.min(15000, 2000 * state.saveRetries);
    state.retryTimer = setTimeout(() => performSave(), delay);
  }
}

const debouncedSave = debounce(() => {
  performSave();
}, 1500);

function flushSaveNow() {
  debouncedSave.cancel();
  return performSave();
}

function scheduleSave() {
  if (!state.running || state.submitting) return;
  setSaveStatus("saving", "Unsaved...");
  debouncedSave();
}

function setupFontControls() {
  const saved = (() => {
    try {
      return localStorage.getItem("jud_font_scale") || "1";
    } catch {
      return "1";
    }
  })();
  const activeScale = FONT_SCALES.includes(saved) ? saved : "1";

  const apply = (scale) => {
    document.documentElement.style.setProperty("--exam-font-scale", scale);
    document.querySelectorAll("[data-font-scale]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.getAttribute("data-font-scale") === scale));
    });
    try {
      localStorage.setItem("jud_font_scale", scale);
    } catch {
      // ignore
    }
  };

  apply(activeScale);
  document.querySelectorAll("[data-font-scale]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const s = btn.getAttribute("data-font-scale");
      if (FONT_SCALES.includes(s)) apply(s);
    });
  });
}

function setMobilePaletteOpen(open) {
  $("paletteSidebar")?.classList.toggle("is-open", open);
  $("paletteScrim")?.classList.toggle("is-open", open);
}

function updateProgressAndPalette() {
  const total = state.order.length;
  const answered = Object.keys(state.answers).filter((k) => Boolean(state.answers[k])).length;
  const counter = $("answeredCount");
  if (counter) counter.textContent = `Answered ${answered}/${total}`;
  const fill = $("examProgressFill");
  if (fill) fill.style.width = total > 0 ? `${Math.round((answered / total) * 100)}%` : "0%";
  state.palette?.update({
    order: state.order,
    currentIndex: state.currentIndex,
    answers: state.answers,
    marked: state.marked,
    visited: state.visited,
  });
}

function renderQuestion(animate = false) {
  const qid = state.order[state.currentIndex];
  const q = state.qMap.get(qid);
  state.visited.add(qid);

  const card = $("questionCard");
  if (card && animate) {
    card.classList.remove("is-entering");
    void card.offsetWidth;
    card.classList.add("is-entering");
  }

  $("questionCounter").textContent = `Question ${state.currentIndex + 1} / ${state.order.length}`;
  const isMarked = state.marked.has(qid);
  $("markedChip").hidden = !isMarked;
  $("markBtn").textContent = isMarked ? "Unmark" : "Mark";

  const subjChip = $("questionSubjectChip");
  const subj = q?.subject || state.exam?.subject || "";
  subjChip.textContent = subj;
  subjChip.hidden = !subj;

  $("questionText").textContent = q ? q.question : "This question is no longer available in the bank.";

  const imgWrap = $("questionImageWrap");
  const safeImg = sanitizeHttpUrl(q?.image);
  if (safeImg) {
    const img = el("img", {
      src: safeImg,
      alt: `Question ${state.currentIndex + 1} illustration`,
      referrerpolicy: "no-referrer",
    });
    img.addEventListener("error", () => {
      imgWrap.replaceChildren(el("div", { class: "question-image-fallback", text: "Image could not be loaded." }));
    });
    imgWrap.replaceChildren(img);
    imgWrap.hidden = false;
  } else {
    imgWrap.replaceChildren();
    imgWrap.hidden = true;
  }

  const displayedOrder = state.optionMap[qid] || ["A", "B", "C", "D"];
  const selectedKey = state.answers[qid] || null;

  const list = $("optionsList");
  list.replaceChildren(
    ...displayedOrder.map((canonicalKey, idx) => {
      const displayLetter = String.fromCharCode(65 + idx);
      const isSelected = selectedKey === canonicalKey;
      const strikeId = `${qid}:${canonicalKey}`;
      const isStruck = state.struck.has(strikeId);
      const optText = q?.options?.[canonicalKey] ?? "";

      const optBtn = el(
        "button",
        {
          type: "button",
          class: isStruck ? "option-btn is-struck" : "option-btn",
          role: "radio",
          "aria-checked": String(isSelected),
          onClick: () => selectOption(canonicalKey),
        },
        el("span", { class: "option-badge", "aria-hidden": "true", text: displayLetter }),
        el("span", { class: "option-text", text: optText })
      );

      const strikeBtn = el(
        "button",
        {
          type: "button",
          class: "strike-btn",
          "aria-pressed": String(isStruck),
          "aria-label": isStruck ? `Restore option ${displayLetter}` : `Cross out option ${displayLetter}`,
          title: isStruck ? "Restore option" : "Cross out option",
          onClick: () => {
            if (state.struck.has(strikeId)) state.struck.delete(strikeId);
            else state.struck.add(strikeId);
            renderQuestion(false);
          },
        },
        icon("strike", 16)
      );

      return el("div", { class: "option-row" }, optBtn, strikeBtn);
    })
  );

  $("prevBtn").disabled = state.currentIndex <= 0;
  $("nextBtn").disabled = state.currentIndex >= state.order.length - 1;
  $("clearBtn").disabled = !selectedKey;
  $("saveNextBtn").textContent =
    state.currentIndex >= state.order.length - 1 ? "Save & Finish" : "Save & Next";

  updateProgressAndPalette();
}

function selectOption(canonicalKey) {
  if (!state.running || state.submitting) return;
  const qid = state.order[state.currentIndex];
  if (state.answers[qid] === canonicalKey) return;
  state.answers[qid] = canonicalKey;
  renderQuestion(false);
  scheduleSave();
}

function clearOption() {
  if (!state.running || state.submitting) return;
  const qid = state.order[state.currentIndex];
  if (!state.answers[qid]) return;
  delete state.answers[qid];
  renderQuestion(false);
  scheduleSave();
}

function toggleMark() {
  if (!state.running || state.submitting) return;
  const qid = state.order[state.currentIndex];
  if (state.marked.has(qid)) state.marked.delete(qid);
  else state.marked.add(qid);
  renderQuestion(false);
  scheduleSave();
}

function goToIndex(nextIndex) {
  if (!state.running || state.submitting) return;
  if (nextIndex < 0 || nextIndex >= state.order.length) return;
  if (nextIndex === state.currentIndex) {
    setMobilePaletteOpen(false);
    return;
  }
  accumulateCurrentQuestionTime();
  state.currentIndex = nextIndex;
  state.questionEnteredAt = Date.now();
  setMobilePaletteOpen(false);
  renderQuestion(true);
  debouncedSave.flush();
}

function openSubmitConfirm() {
  if (!state.running || state.submitting) return;
  const total = state.order.length;
  const answered = Object.keys(state.answers).filter((k) => Boolean(state.answers[k])).length;
  const unanswered = total - answered;
  const marked = state.marked.size;

  const summary = el(
    "div",
    { class: "stack-3" },
    el("p", {
      class: "muted text-sm",
      text: "Once submitted, you cannot change your answers or restart this exam.",
    }),
    el(
      "div",
      { class: "exam-specs", style: { marginBlock: "8px" } },
      el("div", { class: "exam-spec" }, el("strong", { text: String(answered) }), el("span", { text: "Answered" })),
      el("div", { class: "exam-spec" }, el("strong", { text: String(unanswered) }), el("span", { text: "Unanswered" })),
      el("div", { class: "exam-spec" }, el("strong", { text: String(marked) }), el("span", { text: "Marked" }))
    ),
    unanswered > 0
      ? el("div", {
          class: "banner banner-warning text-xs",
          text: `You still have ${unanswered} unanswered question${unanswered === 1 ? "" : "s"}.`,
        })
      : null
  );

  const confirmBtn = el(
    "button",
    {
      type: "button",
      class: "btn btn-danger",
      onClick: () => {
        modal.close();
        handleSubmit(false);
      },
    },
    el("span", { class: "btn-label", text: "Submit Exam" })
  );

  const modal = openModal({
    title: "Submit your exam?",
    content: summary,
    actions: [
      el("button", {
        type: "button",
        class: "btn btn-secondary",
        text: "Review answers",
        onClick: () => modal.close(),
      }),
      confirmBtn,
    ],
  });
}

function cleanupSession() {
  state.running = false;
  debouncedSave.cancel();
  clearTimeout(state.retryTimer);
  state.timer?.stop();
  window.removeEventListener("beforeunload", onBeforeUnload);
  document.removeEventListener("visibilitychange", onVisibilityChange);
  window.removeEventListener("blur", onWindowBlur);
  window.removeEventListener("keydown", onKeyDown);
  window.removeEventListener("online", onWindowOnline);
  try {
    state.channel?.close();
  } catch {
    // ignore
  }
  state.channel = null;
}

async function handleSubmit(autoSubmitted = false) {
  if (state.submitting || !state.attempt) return;
  state.submitting = true;
  debouncedSave.cancel();
  clearTimeout(state.retryTimer);
  accumulateCurrentQuestionTime();

  const submitBtn = $("headerSubmitBtn");
  setButtonLoading(submitBtn, true);
  hideSubmitBanner();

  const durationSec = Number(state.attempt.durationMinutes || state.exam.durationMinutes || LIMITS.DEFAULT_DURATION_MIN) * 60;
  const startedAtMs = toMillis(state.attempt.startedAt) || Date.now();
  const serverNow = Date.now() + getClockOffset();
  const elapsedSec = Math.min(LIMITS.MAX_TIME_SPENT, Math.max(0, Math.floor((serverNow - startedAtMs) / 1000)));
  const deadlineWithGraceMs = startedAtMs + (durationSec + LIMITS.SUBMIT_GRACE_SEC) * 1000;
  const lateSubmit = serverNow > deadlineWithGraceMs;

  // Firestore rules forbid adding new answers after the 60s grace window.
  const answersToSubmit = lateSubmit ? { ...state.lastSavedAnswers } : { ...state.answers };
  const payload = {
    answers: answersToSubmit,
    marked: Array.from(state.marked),
    timeSpentPerQuestion: { ...state.timeSpent },
    tabSwitchCount: state.tabSwitchCount,
    timeTakenSeconds: Math.min(elapsedSec, durationSec + LIMITS.SUBMIT_GRACE_SEC),
    autoSubmitted: Boolean(autoSubmitted || lateSubmit),
    lateSubmit,
  };

  try {
    localStorage.setItem(
      `jud_pending_grade_${state.attempt.id}`,
      JSON.stringify({
        examId: state.examId,
        uid: state.user.uid,
        ...payload,
        localAnswers: state.answers,
        savedAt: Date.now(),
      })
    );
  } catch {
    // ignore storage quota errors
  }

  try {
    await submitAttempt(state.examId, state.user.uid, payload);
  } catch (err) {
    let submittedOk = false;
    const inner = extractInnerError(err);
    if (!payload.lateSubmit && inner.includes("Missing or insufficient permissions")) {
      try {
        await submitAttempt(state.examId, state.user.uid, {
          ...payload,
          answers: { ...state.lastSavedAnswers },
          autoSubmitted: true,
          lateSubmit: true,
        });
        payload.answers = { ...state.lastSavedAnswers };
        payload.autoSubmitted = true;
        payload.lateSubmit = true;
        submittedOk = true;
      } catch {
        submittedOk = false;
      }
    }
    if (!submittedOk) {
      let latest = null;
      try {
        latest = await getAttempt(state.examId, state.user.uid);
      } catch {
        latest = null;
      }
      if (!latest || latest.status !== "submitted") {
        state.submitting = false;
        setButtonLoading(submitBtn, false);
        showSubmitBanner(
          `Could not submit exam: ${formatError(err)} Please click Submit again once your connection is steady.`,
          false
        );
        return;
      }
    }
  }

  cleanupSession();

  // Attempt immediate grading; if anything fails (e.g. offline), result.html completes it.
  try {
    const keys = await getExamKeys(state.examId);
    const mergedAttempt = {
      ...state.attempt,
      ...payload,
      status: "submitted",
      submittedAt: new Date(),
    };
    const grade = gradeAttempt({
      attempt: mergedAttempt,
      questions: state.questions,
      keys,
      exam: state.exam,
    });
    const lbPayload = buildLeaderboardPayload(mergedAttempt, grade, state.user.photoURL);
    if (state.isAdmin) {
      await adminSaveVerifiedGrade(state.examId, state.user.uid, { ...grade, verified: true }, lbPayload);
    } else {
      await saveAttemptGradeOnce(state.examId, state.user.uid, grade);
      try {
        await createLeaderboardEntryOnce(state.examId, state.user.uid, lbPayload);
      } catch {
        // Ignore if entry already exists; result.html or admin verification handles consistency.
      }
    }
    try {
      localStorage.removeItem(`jud_pending_grade_${state.attempt.id}`);
    } catch {
      // ignore
    }
  } catch {
    // result.html will finish grading automatically with retry UI.
  }

  location.replace(`./result.html?exam=${encodeURIComponent(state.examId)}`);
}

function onBeforeUnload(e) {
  if (!state.running || state.submitting) return;
  debouncedSave.flush();
  e.preventDefault();
  e.returnValue = "";
}

function recordTabSwitch() {
  if (!state.running || state.submitting || state.tabLocked) return;
  const now = Date.now();
  if (now - state.lastSwitchAt < 1000) return;
  state.lastSwitchAt = now;
  state.tabSwitchCount += 1;
  scheduleSave();

  if (!document.querySelector(".modal-backdrop")) {
    const modal = openModal({
      title: "Tab switch detected",
      content: el(
        "p",
        {
          class: "muted text-sm",
          text: `Leaving the exam tab has been recorded (${state.tabSwitchCount} time${state.tabSwitchCount === 1 ? "" : "s"}). Please stay on this tab until you submit.`,
        }
      ),
      actions: [
        el("button", {
          type: "button",
          class: "btn btn-primary",
          text: "Return to exam",
          onClick: () => modal.close(),
        }),
      ],
    });
  }
}

function onVisibilityChange() {
  if (!state.running || state.submitting) return;
  if (document.hidden) {
    accumulateCurrentQuestionTime();
    debouncedSave.flush();
    recordTabSwitch();
  } else {
    state.questionEnteredAt = Date.now();
  }
}

function onWindowBlur() {
  if (!state.running || state.submitting) return;
  if (!document.hasFocus()) {
    recordTabSwitch();
  }
}

function onWindowOnline() {
  if (!state.running || state.submitting || state.saveBlocked) return;
  state.saveRetries = 0;
  flushSaveNow();
}

function onKeyDown(e) {
  if (!state.running || state.submitting || state.tabLocked) return;
  if (document.querySelector(".modal-backdrop")) return;
  const tag = e.target instanceof HTMLElement ? e.target.tagName : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.ctrlKey || e.metaKey || e.altKey) {
    return;
  }

  const key = e.key;
  if (key === "ArrowLeft") {
    e.preventDefault();
    goToIndex(state.currentIndex - 1);
  } else if (key === "ArrowRight") {
    e.preventDefault();
    goToIndex(state.currentIndex + 1);
  } else if (key === "Enter") {
    e.preventDefault();
    if (state.currentIndex < state.order.length - 1) {
      goToIndex(state.currentIndex + 1);
    } else {
      openSubmitConfirm();
    }
  } else if (key === "m" || key === "M") {
    e.preventDefault();
    toggleMark();
  } else if (key === "c" || key === "C") {
    e.preventDefault();
    clearOption();
  } else if (/^[1-4]$/.test(key)) {
    e.preventDefault();
    const qid = state.order[state.currentIndex];
    const displayed = state.optionMap[qid] || ["A", "B", "C", "D"];
    selectOption(displayed[Number(key) - 1]);
  } else if (/^[a-dA-D]$/.test(key)) {
    e.preventDefault();
    const qid = state.order[state.currentIndex];
    const displayed = state.optionMap[qid] || ["A", "B", "C", "D"];
    selectOption(displayed[key.toUpperCase().charCodeAt(0) - 65]);
  }
}

function initSingleTabLock() {
  if (typeof BroadcastChannel === "undefined") return;
  const ch = new BroadcastChannel(`ju-d-exam-${state.examId}`);
  state.channel = ch;
  ch.onmessage = (event) => {
    const msg = event.data;
    if (!msg || msg.tabId === state.tabId) return;
    if (msg.type === "ping" && state.running && !state.tabLocked) {
      ch.postMessage({ type: "pong", tabId: state.tabId });
    } else if (msg.type === "pong" && !state.tabLocked) {
      state.tabLocked = true;
      state.running = false;
      debouncedSave.cancel();
      state.timer?.stop();
      openModal({
        title: "Exam already open in another tab",
        dismissible: false,
        content: el("p", {
          class: "muted text-sm",
          text: "To prevent conflicting autosaves, this exam can only stay active in one browser tab at a time. Switch back to your original tab or return home.",
        }),
        actions: [
          el("a", {
            href: "./index.html",
            class: "btn btn-primary",
            text: "Return to exams",
          }),
        ],
      });
    }
  };
  ch.postMessage({ type: "ping", tabId: state.tabId });
}

function wireRunnerControls() {
  setupFontControls();
  $("prevBtn").onclick = () => goToIndex(state.currentIndex - 1);
  $("nextBtn").onclick = () => goToIndex(state.currentIndex + 1);
  $("clearBtn").onclick = () => clearOption();
  $("markBtn").onclick = () => toggleMark();
  $("saveNextBtn").onclick = () => {
    if (state.currentIndex >= state.order.length - 1) {
      flushSaveNow();
      openSubmitConfirm();
    } else {
      goToIndex(state.currentIndex + 1);
    }
  };
  $("headerSubmitBtn").onclick = () => openSubmitConfirm();
  $("openPaletteBtn").onclick = () => setMobilePaletteOpen(true);
  $("closePaletteBtn").onclick = () => setMobilePaletteOpen(false);
  $("paletteScrim").onclick = () => setMobilePaletteOpen(false);
  $("examBackLink").onclick = async (e) => {
    if (!state.running || state.submitting) return;
    e.preventDefault();
    const ok = await confirmModal({
      title: "Leave the exam room?",
      message: "Your answers are saved, but the countdown timer will keep running while you are away.",
      confirmLabel: "Leave anyway",
      cancelLabel: "Stay in exam",
    });
    if (ok) {
      await flushSaveNow();
      window.removeEventListener("beforeunload", onBeforeUnload);
      location.href = "./index.html";
    }
  };
}

function enterRunner(attempt) {
  state.attempt = attempt;
  state.order = Array.isArray(attempt.order) && attempt.order.length
    ? attempt.order.map(String)
    : state.questions.map((q) => String(q.id));
  state.optionMap = attempt.optionMap && typeof attempt.optionMap === "object" ? attempt.optionMap : {};
  state.answers = { ...(attempt.answers || {}) };
  state.lastSavedAnswers = { ...(attempt.answers || {}) };
  state.marked = new Set(Array.isArray(attempt.marked) ? attempt.marked.map(String) : []);
  state.visited = new Set(Object.keys(state.answers));
  state.timeSpent = { ...(attempt.timeSpentPerQuestion || {}) };
  state.tabSwitchCount = Number(attempt.tabSwitchCount || 0);
  state.currentIndex = 0;
  state.questionEnteredAt = Date.now();
  state.running = true;

  $("examErrorShell").hidden = true;
  $("examStartShell").hidden = true;
  $("examRunnerShell").hidden = false;

  $("examTitle").textContent = state.exam.title;
  document.title = `${state.exam.title} — JU-D Exam Portal`;
  setSaveStatus("saved", "Saved");

  state.palette = createQuestionPalette({
    gridEl: $("paletteGrid"),
    legendEl: $("paletteLegend"),
    summaryEl: $("paletteSummary"),
    onSelect: (idx) => goToIndex(idx),
  });
  state.palette.init(state.order);

  wireRunnerControls();
  renderQuestion(false);

  window.addEventListener("beforeunload", onBeforeUnload);
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("blur", onWindowBlur);
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("online", onWindowOnline);

  initSingleTabLock();

  const startedAtMs = toMillis(attempt.startedAt) || Date.now();
  const durationSeconds =
    Number(attempt.durationMinutes || state.exam.durationMinutes || LIMITS.DEFAULT_DURATION_MIN) * 60;

  state.timer = createExamTimer({
    startedAtMs,
    durationSeconds,
    onTick: ({ remainingSec, level }) => {
      $("timerDisplay").textContent = formatTimer(remainingSec);
      $("examTimer").dataset.level = level;
    },
    onWarning: (mins) => {
      const msg = `${mins} minute${mins === 1 ? "" : "s"} remaining.`;
      toast(msg, mins === 1 ? "danger" : "warning", 5000);
      const announcer = $("timerAnnouncer");
      if (announcer) announcer.textContent = msg;
    },
    onExpire: () => {
      toast("Time is up. Submitting your exam now...", "warning", 5000);
      handleSubmit(true);
    },
  });
  state.timer.start();
}

function showStartGate() {
  const { exam } = state;
  const marks = getExamMarks(exam);
  const win = getExamWindowState(exam);

  $("examErrorShell").hidden = true;
  $("examRunnerShell").hidden = true;
  $("examStartShell").hidden = false;

  renderHeader($("startHeader"), {
    user: state.user,
    isAdmin: state.isAdmin,
    active: "exam",
    onSignOut: performSignOut,
  });

  $("startSubject").textContent = exam.subject || "General";
  $("startWindow").textContent = win.label || "Open now";
  $("startTitle").textContent = exam.title;
  $("startDesc").textContent = exam.description || "";
  $("startDesc").hidden = !exam.description;

  $("startQuestions").textContent = String(state.questions.length);
  $("startMarks").textContent = formatMilli(marks.totalMarksMilli);
  $("startDuration").textContent = `${exam.durationMinutes || LIMITS.DEFAULT_DURATION_MIN} min`;

  const instructions = Array.isArray(exam.instructions) && exam.instructions.length
    ? exam.instructions
    : [
        `Each correct answer awards ${formatMilli(marks.marksPerQuestionMilli)} marks.`,
        marks.negativeMarkingMilli > 0
          ? `Each wrong answer deducts ${formatMilli(marks.negativeMarkingMilli)} marks.`
          : "There is no negative marking for wrong answers.",
        "Every answer selection is automatically saved to Firebase.",
        "Final score combines your exam marks with your saved GPA marks (out of 10).",
      ];
  $("startInstructions").replaceChildren(...instructions.map((line) => el("li", { text: line })));

  const startBtn = $("confirmStartBtn");
  if (!win.open && !state.isAdmin) {
    startBtn.disabled = true;
    startBtn.querySelector(".btn-label").textContent =
      win.state === "upcoming" ? "Not open yet" : "Exam closed";
    return;
  }

  startBtn.disabled = false;
  startBtn.onclick = async () => {
    setButtonLoading(startBtn, true);
    try {
      const seed = generateSeed();
      const { order, optionMap } = buildAttemptOrder(
        state.questions,
        seed,
        exam.shuffleQuestions !== false,
        exam.shuffleOptions !== false
      );
      const created = await createAttemptAtomic({
        exam,
        user: state.user,
        isAdmin: state.isAdmin,
        shuffleSeed: seed,
        order,
        optionMap,
      });
      enterRunner(created);
    } catch (err) {
      // If an attempt was already created in another tab, reload it seamlessly.
      const existing = await getAttempt(state.examId, state.user.uid).catch(() => null);
      if (existing) {
        if (existing.status === "submitted") {
          location.replace(`./result.html?exam=${encodeURIComponent(state.examId)}`);
        } else {
          enterRunner(existing);
        }
        return;
      }
      toast(formatError(err), "danger", 6000);
      setButtonLoading(startBtn, false);
    }
  };
}

watchAuth({
  mode: "student",
  onReady: async ({ user, profile, isAdmin }) => {
    state.user = user;
    state.profile = profile;
    state.isAdmin = isAdmin;

    const params = new URLSearchParams(location.search);
    const examId = (params.get("exam") || "").trim();
    if (!isValidDocId(examId)) {
      showError("Invalid exam link", "The requested exam identifier is missing or invalid.");
      return;
    }
    state.examId = examId;

    try {
      const [exam, existingAttempt] = await Promise.all([
        getExam(examId),
        getAttempt(examId, user.uid),
      ]);

      if (!exam) {
        if (existingAttempt?.status === "submitted") {
          location.replace(`./result.html?exam=${encodeURIComponent(examId)}`);
          return;
        }
        showError("Exam not found", "This exam may have been removed by the administrator.");
        return;
      }

      if (existingAttempt?.status === "submitted") {
        location.replace(`./result.html?exam=${encodeURIComponent(examId)}`);
        return;
      }

      if (exam.status !== "published" && !isAdmin && !existingAttempt) {
        showError("Exam unavailable", "This exam is currently not published for students.");
        return;
      }

      const questions = await getExamQuestions(examId);
      if (!questions.length) {
        showError("No questions yet", "This exam does not have any questions uploaded yet.");
        return;
      }

      state.exam = exam;
      state.questions = questions;
      state.qMap = new Map(questions.map((q) => [String(q.id), q]));
      cacheQuestionsLocally(examId, questions);

      if (existingAttempt) {
        await syncServerClockOnResume(examId, user.uid);
        enterRunner(existingAttempt);
        return;
      }

      // Enforce mandatory GPA before the student's first exam
      if (!hasValidGpa(profile) && !isAdmin) {
        showStartGate();
        openGpaModal({
          required: true,
          onSave: async (calc) => {
            await saveStudentGpa(user.uid, calc);
            state.profile = { ...state.profile, gpa: calc };
          },
        });
        return;
      }

      showStartGate();
    } catch (err) {
      showError("Could not load exam", formatError(err));
    }
  },
});

/**
 * Exam room controller (exam.html).
 * Features: early repo-question prefetch & parallel loading, pre-start confirmation gate,
 * mandatory GPA check, atomic one-attempt creation, full-paper single-page layout (with
 * All/Unanswered/Marked filter chips, IntersectionObserver active tracking, and smooth-
 * scrolling palette), server-clock-anchored timer (non-blocking resume sync), single-tab
 * lock, dirty-guarded 2.5s debounced autosave, option strike-through, font-size controls,
 * keyboard shortcuts, tab-switch warning, late-submit reconciliation, and grading kickoff.
 */
import {
  adminSaveVerifiedGrade,
  createAttemptAtomic,
  createLeaderboardEntryOnce,
  getAttempt,
  getCachedExam,
  getExam,
  getExamKeys,
  ensureSubmittedExamKeyAccess,
  getExamQuestions,
  prefetchRepoQuestions,
  saveAttemptGradeOnce,
  saveAttemptProgress,
  saveStudentGpa,
  submitAttempt,
  syncServerClockOnResume,
} from "./db.js?v=20261217-submitted-key-marker-v2";
import { buildLeaderboardPayload, gradeAttempt } from "./grading.js";
import { performSignOut, watchAuth } from "./guard.js";
import { createQuestionPalette } from "./palette.js";
import { buildAttemptOrder, generateSeed } from "./shuffle.js";
import { cacheClear, getClockOffset } from "./state.js";
import { createExamTimer } from "./timer.js";
import {
  confirmModal,
  icon,
  openGpaModal,
  openModal,
  renderHeader,
  setButtonLoading,
  toast,
} from "./ui.js?v=20261220-theme-view-transition-v2";
import {
  $,
  appendRichContent,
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
  sanitizeCommitSha,
  sanitizeHttpUrl,
  toMillis,
} from "./utils.js?v=20261217-rich-images-v1";

// Start downloading repo-hosted questions immediately in parallel with Firebase auth.
const initialUrlExamId = (new URLSearchParams(location.search).get("exam") || "").trim();
if (isValidDocId(initialUrlExamId)) {
  prefetchRepoQuestions(getCachedExam(initialUrlExamId));
}

const FONT_SCALES = ["0.9", "1", "1.15"];
const AUTOSAVE_DEBOUNCE_MS = 2500;

const state = {
  user: null,
  profile: null,
  profilePromise: null,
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
  paperFilter: "all", // all | unanswered | marked
  cardRefs: [],
  observer: null,
  visibleIndices: new Set(),
  suppressObserverUntil: 0,
  running: false,
  submitting: false,
  dirty: false,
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

function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function showError(title, message) {
  $("examStartShell").hidden = true;
  $("examRunnerShell").hidden = true;
  $("examErrorShell").hidden = false;
  $("examErrorTitle").textContent = title;
  $("examErrorMsg").textContent = message;
  if (state.user) {
    renderHeader($("errorHeader"), {
      user: { ...state.user, avatarDataUrl: state.profile?.avatarDataUrl || null, gpa: state.profile?.gpa || null },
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
          state.dirty = true;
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
  if (!state.running || state.submitting || state.saveBlocked || !state.attempt || !state.dirty) {
    return;
  }
  clearTimeout(state.retryTimer);
  accumulateCurrentQuestionTime();
  state.dirty = false;

  const snapshotAnswers = { ...state.answers };
  const snapshotMarked = Array.from(state.marked);
  const snapshotTime = { ...state.timeSpent };
  const snapshotTabs = state.tabSwitchCount;

  setSaveStatus("saving", "Saving on this device...");
  try {
    localStorage.setItem(`jud_draft_${state.attempt.id}`, JSON.stringify({
      answers: snapshotAnswers,
      marked: snapshotMarked,
      timeSpentPerQuestion: snapshotTime,
      tabSwitchCount: snapshotTabs,
      savedAt: Date.now(),
    }));
    state.lastSavedAnswers = snapshotAnswers;
    state.saveRetries = 0;
    if (!state.dirty) setSaveStatus("saved", "Saved on this device");
    hideSubmitBanner();
  } catch {
    state.dirty = true;
    setSaveStatus("error", "Local save unavailable");
    showSubmitBanner("This browser could not save your draft locally. Keep this tab open until you submit.", false);
  }
}

const debouncedSave = debounce(() => {
  performSave();
}, AUTOSAVE_DEBOUNCE_MS);

function flushSaveNow() {
  debouncedSave.cancel();
  if (!state.dirty) return Promise.resolve();
  return performSave();
}

function scheduleSave() {
  if (!state.running || state.submitting) return;
  state.dirty = true;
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
    btn.onclick = () => {
      const s = btn.getAttribute("data-font-scale");
      if (FONT_SCALES.includes(s)) apply(s);
    };
  });
}

function setMobilePaletteOpen(open) {
  $("paletteSidebar")?.classList.toggle("is-open", open);
  $("paletteScrim")?.classList.toggle("is-open", open);
}

function countAnswered() {
  let n = 0;
  for (const qid of state.order) {
    if (state.answers[qid]) n += 1;
  }
  return n;
}

function updateActiveLabel() {
  const label = $("activeQuestionLabel");
  if (label) {
    label.textContent = `Q${state.currentIndex + 1} / ${state.order.length}`;
  }
}

function updateProgressAndPalette() {
  const total = state.order.length;
  const answered = countAnswered();
  const unanswered = Math.max(0, total - answered);
  const marked = state.marked.size;

  const counter = $("answeredCount");
  if (counter) counter.textContent = `Answered ${answered}/${total}`;
  const mobileCounter = $("mobilePaletteCount");
  if (mobileCounter) mobileCounter.textContent = `${answered}/${total}`;
  const fill = $("examProgressFill");
  if (fill) fill.style.width = total > 0 ? `${Math.round((answered / total) * 100)}%` : "0%";
  const footer = $("footerSummary");
  if (footer) {
    footer.textContent = `Answered ${answered}/${total} · ${unanswered} unanswered · ${marked} marked`;
  }

  document.querySelectorAll("[data-paper-filter]").forEach((btn) => {
    const mode = btn.getAttribute("data-paper-filter");
    if (mode === "all") btn.textContent = `All (${total})`;
    else if (mode === "unanswered") btn.textContent = `Unanswered (${unanswered})`;
    else if (mode === "marked") btn.textContent = `Marked (${marked})`;
    btn.setAttribute("aria-pressed", String(mode === state.paperFilter));
  });

  updateActiveLabel();
  state.palette?.update({
    order: state.order,
    currentIndex: state.currentIndex,
    answers: state.answers,
    marked: state.marked,
    visited: state.visited,
  });
}

function applyPaperFilter(mode) {
  state.paperFilter = mode === "unanswered" || mode === "marked" ? mode : "all";
  let visibleCount = 0;

  for (let i = 0; i < state.cardRefs.length; i += 1) {
    const ref = state.cardRefs[i];
    const hasAns = Boolean(state.answers[ref.qid]);
    const isMarked = state.marked.has(ref.qid);
    const show =
      state.paperFilter === "all" ||
      (state.paperFilter === "unanswered" && !hasAns) ||
      (state.paperFilter === "marked" && isMarked);
    ref.card.hidden = !show;
    if (!show) state.visibleIndices.delete(i);
    else visibleCount += 1;
  }

  const emptyBox = $("paperEmptyFilter");
  const emptyText = $("paperEmptyText");
  if (emptyBox) {
    emptyBox.hidden = visibleCount > 0;
    if (emptyText && visibleCount === 0) {
      emptyText.textContent =
        state.paperFilter === "unanswered"
          ? "Great job — you have answered every question."
          : state.paperFilter === "marked"
            ? "No questions are currently marked for review."
            : "No questions available.";
    }
  }

  updateProgressAndPalette();
}

function updateQuestionCard(idx) {
  const ref = state.cardRefs[idx];
  if (!ref) return;
  const selectedKey = state.answers[ref.qid] || null;
  const isMarked = state.marked.has(ref.qid);

  ref.markedChip.hidden = !isMarked;
  ref.markBtn.textContent = isMarked ? "Unmark" : "Mark for review";
  ref.markBtn.setAttribute("aria-pressed", String(isMarked));
  // A selected answer is final: no changing or clearing it during this attempt.
  ref.clearBtn.hidden = true;

  for (let j = 0; j < ref.displayedOrder.length; j += 1) {
    const canonicalKey = ref.displayedOrder[j];
    const displayLetter = String.fromCharCode(65 + j);
    const isSelected = selectedKey === canonicalKey;
    const isStruck = state.struck.has(`${ref.qid}:${canonicalKey}`);
    const optBtn = ref.optBtns[j];
    const strikeBtn = ref.strikeBtns[j];
    if (optBtn) {
      optBtn.setAttribute("aria-checked", String(isSelected));
      optBtn.disabled = Boolean(selectedKey);
      optBtn.classList.toggle("is-struck", isStruck);
    }
    if (strikeBtn) {
      strikeBtn.setAttribute("aria-pressed", String(isStruck));
      strikeBtn.setAttribute(
        "aria-label",
        isStruck ? `Restore option ${displayLetter}` : `Cross out option ${displayLetter}`
      );
      strikeBtn.title = isStruck ? "Restore option" : "Cross out option";
    }
  }
}

function setActiveIndex(nextIndex, { scroll = false } = {}) {
  if (nextIndex < 0 || nextIndex >= state.order.length) return;
  const prevIndex = state.currentIndex;
  const qid = state.order[nextIndex];
  const wasVisited = state.visited.has(qid);
  state.visited.add(qid);

  if (nextIndex !== prevIndex) {
    accumulateCurrentQuestionTime();
    state.cardRefs[prevIndex]?.card.classList.remove("is-active");
    state.currentIndex = nextIndex;
    state.questionEnteredAt = Date.now();
    state.cardRefs[nextIndex]?.card.classList.add("is-active");
    updateActiveLabel();
    if (!wasVisited) {
      updateProgressAndPalette();
    } else {
      state.palette?.setCurrent(nextIndex);
    }
  } else {
    state.cardRefs[nextIndex]?.card.classList.add("is-active");
    if (!wasVisited) updateProgressAndPalette();
  }

  if (scroll) {
    const ref = state.cardRefs[nextIndex];
    if (ref) {
      state.suppressObserverUntil = performance.now() + 550;
      ref.card.scrollIntoView({
        behavior: prefersReducedMotion() ? "auto" : "smooth",
        block: "start",
      });
    }
  }
}

function setupScrollObserver() {
  state.observer?.disconnect();
  state.visibleIndices.clear();
  if (typeof IntersectionObserver === "undefined") return;

  const observer = new IntersectionObserver(
    (entries) => {
      let addedVisited = false;
      for (const entry of entries) {
        const idx = Number(entry.target.dataset.index);
        if (!Number.isInteger(idx)) continue;
        if (entry.isIntersecting && !entry.target.hidden) {
          state.visibleIndices.add(idx);
          const qid = state.order[idx];
          if (qid && !state.visited.has(qid)) {
            state.visited.add(qid);
            addedVisited = true;
          }
        } else {
          state.visibleIndices.delete(idx);
        }
      }

      if (performance.now() < state.suppressObserverUntil) {
        if (addedVisited) updateProgressAndPalette();
        return;
      }

      if (state.visibleIndices.size > 0) {
        let topIdx = Infinity;
        for (const i of state.visibleIndices) {
          if (i < topIdx && !state.cardRefs[i]?.card.hidden) topIdx = i;
        }
        if (Number.isFinite(topIdx) && topIdx !== state.currentIndex) {
          setActiveIndex(topIdx, { scroll: false });
          if (addedVisited) updateProgressAndPalette();
          return;
        }
      }

      if (addedVisited) updateProgressAndPalette();
    },
    { rootMargin: "-84px 0px -58% 0px", threshold: 0 }
  );

  for (const ref of state.cardRefs) {
    observer.observe(ref.card);
  }
  state.observer = observer;
}

function selectOptionFor(idx, canonicalKey) {
  if (!state.running || state.submitting) return;
  const qid = state.order[idx];
  if (!qid) return;
  setActiveIndex(idx, { scroll: false });
  // One-time selection lock: once any option is chosen, every option stays locked.
  if (state.answers[qid]) return;
  state.answers[qid] = canonicalKey;
  updateQuestionCard(idx);
  updateProgressAndPalette();
  scheduleSave();
}

function clearOptionFor(idx) {
  if (!state.running || state.submitting) return;
  const qid = state.order[idx];
  if (!qid || !state.answers[qid]) return;
  setActiveIndex(idx, { scroll: false });
  delete state.answers[qid];
  updateQuestionCard(idx);
  updateProgressAndPalette();
  scheduleSave();
}

function toggleMarkFor(idx) {
  if (!state.running || state.submitting) return;
  const qid = state.order[idx];
  if (!qid) return;
  setActiveIndex(idx, { scroll: false });
  if (state.marked.has(qid)) state.marked.delete(qid);
  else state.marked.add(qid);
  updateQuestionCard(idx);
  updateProgressAndPalette();
  scheduleSave();
}

function toggleStrikeFor(idx, canonicalKey) {
  const qid = state.order[idx];
  if (!qid) return;
  setActiveIndex(idx, { scroll: false });
  const strikeId = `${qid}:${canonicalKey}`;
  if (state.struck.has(strikeId)) state.struck.delete(strikeId);
  else state.struck.add(strikeId);
  updateQuestionCard(idx);
}

function renderAllQuestions() {
  const paper = $("questionPaper");
  const total = state.order.length;
  const frag = document.createDocumentFragment();
  state.cardRefs = [];

  for (let idx = 0; idx < total; idx += 1) {
    const qid = state.order[idx];
    const q = state.qMap.get(qid);
    const displayedOrder = state.optionMap[qid] || ["A", "B", "C", "D"];
    const selectedKey = state.answers[qid] || null;
    const isMarked = state.marked.has(qid);
    const subj = q?.subject || state.exam?.subject || "";
    const qTextId = `q-text-${idx}`;

    const markedChip = el("span", {
      class: "chip-static chip-review",
      text: "Marked for review",
      hidden: !isMarked,
    });
    const subjChip = subj ? el("span", { class: "chip-static", text: subj }) : null;

    const metaRow = el(
      "div",
      { class: "question-meta" },
      el("span", { class: "question-number tnum", text: `Question ${idx + 1} / ${total}` }),
      el("div", { class: "row", style: { gap: "8px" } }, markedChip, subjChip)
    );

    const qTextEl = el("div", {
      class: "question-text rich-content",
      id: qTextId,
    });
    appendRichContent(qTextEl, q ? q.question : "This question is no longer available in the bank.");

    let imgWrap = null;
    const safeImg = sanitizeHttpUrl(q?.image);
    if (safeImg) {
      const wrap = el("div", { class: "question-image-wrap" });
      const img = el("img", {
        src: safeImg,
        alt: `Question ${idx + 1} illustration`,
        loading: "lazy",
        decoding: "async",
        referrerpolicy: "no-referrer",
      });
      img.addEventListener("error", () => {
        wrap.replaceChildren(el("div", { class: "question-image-fallback", text: "Image could not be loaded." }));
      });
      wrap.append(img);
      imgWrap = wrap;
    }

    const optBtns = [];
    const strikeBtns = [];
    const optionsList = el("div", {
      class: "options-list",
      role: "radiogroup",
      "aria-labelledby": qTextId,
    });

    for (let j = 0; j < displayedOrder.length; j += 1) {
      const canonicalKey = displayedOrder[j];
      const displayLetter = String.fromCharCode(65 + j);
      const isSelected = selectedKey === canonicalKey;
      const isStruck = state.struck.has(`${qid}:${canonicalKey}`);
      const optText = q?.options?.[canonicalKey] ?? "";

      const optBtn = el(
        "button",
        {
          type: "button",
          class: isStruck ? "option-btn is-struck" : "option-btn",
          role: "radio",
          "aria-checked": String(isSelected),
          disabled: Boolean(selectedKey),
          onClick: () => selectOptionFor(idx, canonicalKey),
        },
        el("span", { class: "option-badge", "aria-hidden": "true", text: displayLetter }),
        appendRichContent(el("span", { class: "option-text rich-content" }), optText, { imageClass: "option-rich-image" })
      );

      const strikeBtn = el(
        "button",
        {
          type: "button",
          class: "strike-btn",
          "aria-pressed": String(isStruck),
          "aria-label": isStruck ? `Restore option ${displayLetter}` : `Cross out option ${displayLetter}`,
          title: isStruck ? "Restore option" : "Cross out option",
          onClick: () => toggleStrikeFor(idx, canonicalKey),
        },
        icon("strike", 16)
      );

      optBtns.push(optBtn);
      strikeBtns.push(strikeBtn);
      optionsList.append(el("div", { class: "option-row" }, optBtn, strikeBtn));
    }

    const clearBtn = el("button", {
      type: "button",
      class: "btn btn-ghost btn-sm",
      text: "Clear",
      hidden: true,
      disabled: true,
      onClick: () => clearOptionFor(idx),
    });

    const markBtn = el("button", {
      type: "button",
      class: "btn btn-secondary btn-sm",
      text: isMarked ? "Unmark" : "Mark for review",
      "aria-pressed": String(isMarked),
      onClick: () => toggleMarkFor(idx),
    });

    const card = el(
      "article",
      {
        class: idx === state.currentIndex ? "question-card is-active" : "question-card",
        id: `q-card-${idx}`,
        dataset: { index: String(idx), qid },
        onClick: () => setActiveIndex(idx, { scroll: false }),
      },
      metaRow,
      qTextEl,
      imgWrap,
      optionsList,
      el("div", { class: "question-card-actions" }, clearBtn, markBtn)
    );

    state.cardRefs.push({
      card,
      qid,
      displayedOrder,
      optBtns,
      strikeBtns,
      clearBtn,
      markBtn,
      markedChip,
    });
    frag.append(card);
  }

  paper.replaceChildren(frag);
  if (state.order[0]) state.visited.add(state.order[0]);
  updateProgressAndPalette();
  setupScrollObserver();
}

function goToIndex(nextIndex) {
  if (!state.running || state.submitting) return;
  if (nextIndex < 0 || nextIndex >= state.order.length) return;
  setMobilePaletteOpen(false);
  if (state.cardRefs[nextIndex]?.card.hidden) {
    applyPaperFilter("all");
  }
  setActiveIndex(nextIndex, { scroll: true });
  if (state.dirty) flushSaveNow();
}

function openSubmitConfirm() {
  if (!state.running || state.submitting) return;
  const total = state.order.length;
  const answered = countAnswered();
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
  state.observer?.disconnect();
  state.observer = null;
  state.visibleIndices.clear();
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

function setSubmitButtonsLoading(loading) {
  setButtonLoading($("headerSubmitBtn"), loading);
  setButtonLoading($("footerSubmitBtn"), loading);
}

async function handleSubmit(autoSubmitted = false) {
  if (state.submitting || !state.attempt) return;
  state.submitting = true;
  debouncedSave.cancel();
  clearTimeout(state.retryTimer);
  accumulateCurrentQuestionTime();

  setSubmitButtonsLoading(true);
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
    await submitAttempt(state.examId, state.user.uid, payload, state.attempt.id);
  } catch (err) {
    let submittedOk = false;
    const inner = extractInnerError(err);
    let latest = null;
    if (inner.includes("Missing or insufficient permissions")) {
      try {
        latest = await getAttempt(state.examId, state.user.uid, state.attempt.id);
      } catch {
        latest = null;
      }
      if (latest?.status === "submitted") {
        submittedOk = true;
      } else {
        const serverAnswers =
          latest && latest.answers && typeof latest.answers === "object"
            ? { ...latest.answers }
            : { ...state.lastSavedAnswers };
        const serverTabs = Math.max(payload.tabSwitchCount, Number(latest?.tabSwitchCount || 0));
        try {
          await submitAttempt(state.examId, state.user.uid, {
            ...payload,
            answers: serverAnswers,
            tabSwitchCount: serverTabs,
            autoSubmitted: true,
            lateSubmit: true,
          }, state.attempt.id);
          payload.answers = serverAnswers;
          payload.tabSwitchCount = serverTabs;
          payload.autoSubmitted = true;
          payload.lateSubmit = true;
          submittedOk = true;
        } catch {
          submittedOk = false;
        }
      }
    }
    if (!submittedOk) {
      if (!latest) {
        try {
          latest = await getAttempt(state.examId, state.user.uid);
        } catch {
          latest = null;
        }
      }
      if (!latest || latest.status !== "submitted") {
        state.submitting = false;
        setSubmitButtonsLoading(false);
        showSubmitBanner(
          `Could not submit exam: ${formatError(err)} Please click Submit again once your connection is steady.`,
          false
        );
        window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
        return;
      }
    }
  }

  cleanupSession();
  try { localStorage.removeItem(`jud_draft_${state.attempt.id}`); } catch { /* ignore */ }

  // Grade immediately after the submission is confirmed. This keeps newly
  // submitted attempts from appearing as "Pending grade" on the home page.
  // If a transient read/write failure occurs, the result page will retry using
  // the same explicit attempt ID and the locally saved pending-grade backup.
  const submittedAttempt = {
    ...state.attempt,
    ...payload,
    status: "submitted",
    submittedAt: new Date(),
  };
  try {
    await ensureSubmittedExamKeyAccess(state.examId, state.user.uid, state.attempt.id);
    const keys = await getExamKeys(state.examId);
    if (!(keys instanceof Map) || keys.size === 0) {
      throw new Error("No answer key was found for this exam. The submission is saved; grading will retry on the result page.");
    }
    const grade = gradeAttempt({
      attempt: submittedAttempt,
      questions: state.questions,
      keys,
      exam: state.exam,
    });
    if (state.isAdmin) {
      const leaderboardPayload = buildLeaderboardPayload(submittedAttempt, { ...grade, verified: true }, state.user.photoURL || null, state.profile?.avatarDataUrl || null);
      await adminSaveVerifiedGrade(
        state.examId,
        state.user.uid,
        { ...grade, verified: true },
        leaderboardPayload,
        state.attempt.id
      );
    } else {
      await saveAttemptGradeOnce(state.examId, state.user.uid, grade, state.attempt.id);
    }
    try { localStorage.removeItem(`jud_pending_grade_${state.attempt.id}`); } catch { /* ignore */ }
  } catch (gradeError) {
    // Submission remains final. Result page performs its own retry and shows a
    // clear retry action if Firebase still rejects the grade write.
    console.warn("Immediate grading could not be completed; result page will retry:", gradeError);
  }

  location.replace(
    `./result.html?exam=${encodeURIComponent(state.examId)}&attempt=${encodeURIComponent(state.attempt.id)}`
  );
}

function onBeforeUnload(e) {
  if (!state.running || state.submitting) return;
  if (state.dirty) flushSaveNow();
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
      content: el("p", {
        class: "muted text-sm",
        text: `Leaving the exam tab has been recorded (${state.tabSwitchCount} time${state.tabSwitchCount === 1 ? "" : "s"}). Please stay on this tab until you submit.`,
      }),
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
    recordTabSwitch();
    if (state.dirty) flushSaveNow();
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
  if (state.dirty) flushSaveNow();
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
  } else if (key === "Enter" && tag !== "BUTTON" && tag !== "A") {
    e.preventDefault();
    if (state.currentIndex < state.order.length - 1) {
      goToIndex(state.currentIndex + 1);
    } else {
      openSubmitConfirm();
    }
  } else if (key === "m" || key === "M") {
    e.preventDefault();
    toggleMarkFor(state.currentIndex);
  } else if (key === "c" || key === "C") {
    e.preventDefault();
    clearOptionFor(state.currentIndex);
  } else if (/^[1-4]$/.test(key)) {
    e.preventDefault();
    const qid = state.order[state.currentIndex];
    const displayed = state.optionMap[qid] || ["A", "B", "C", "D"];
    selectOptionFor(state.currentIndex, displayed[Number(key) - 1]);
  } else if (/^[a-dA-D]$/.test(key)) {
    e.preventDefault();
    const qid = state.order[state.currentIndex];
    const displayed = state.optionMap[qid] || ["A", "B", "C", "D"];
    selectOptionFor(state.currentIndex, displayed[key.toUpperCase().charCodeAt(0) - 65]);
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
  document.querySelectorAll("[data-paper-filter]").forEach((btn) => {
    btn.onclick = () => applyPaperFilter(btn.getAttribute("data-paper-filter") || "all");
  });
  $("showAllQuestionsBtn")?.addEventListener("click", () => applyPaperFilter("all"));
  $("backToTopBtn")?.addEventListener("click", () => {
    window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  });
  $("headerSubmitBtn")?.addEventListener("click", () => openSubmitConfirm());
  $("footerSubmitBtn")?.addEventListener("click", () => openSubmitConfirm());
  $("openPaletteBtn")?.addEventListener("click", () => setMobilePaletteOpen(true));
  $("closePaletteBtn")?.addEventListener("click", () => setMobilePaletteOpen(false));
  $("paletteScrim")?.addEventListener("click", () => setMobilePaletteOpen(false));
  $("examBackLink")?.addEventListener("click", async (e) => {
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
  });
}

function enterRunner(attempt) {
  state.attempt = attempt;
  state.order = Array.isArray(attempt.order) && attempt.order.length
    ? attempt.order.map(String)
    : state.questions.map((q) => String(q.id));
  state.optionMap = attempt.optionMap && typeof attempt.optionMap === "object" ? attempt.optionMap : {};
  let localDraft = null;
  try {
    localDraft = JSON.parse(localStorage.getItem(`jud_draft_${attempt.id}`) || "null");
  } catch { localDraft = null; }
  state.answers = { ...(attempt.answers || {}), ...(localDraft?.answers || {}) };
  state.lastSavedAnswers = { ...(attempt.answers || {}), ...(localDraft?.answers || {}) };
  state.marked = new Set([...(Array.isArray(attempt.marked) ? attempt.marked.map(String) : []), ...(Array.isArray(localDraft?.marked) ? localDraft.marked.map(String) : [])]);
  state.visited = new Set(Object.keys(state.answers));
  state.timeSpent = { ...(attempt.timeSpentPerQuestion || {}), ...(localDraft?.timeSpentPerQuestion || {}) };
  state.tabSwitchCount = Math.max(Number(attempt.tabSwitchCount || 0), Number(localDraft?.tabSwitchCount || 0));
  state.currentIndex = 0;
  state.paperFilter = "all";
  state.dirty = false;
  state.questionEnteredAt = Date.now();
  state.running = true;

  $("examErrorShell").hidden = true;
  $("examStartShell").hidden = true;
  $("examRunnerShell").hidden = false;
  window.scrollTo({ top: 0, left: 0, behavior: "instant" });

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
  renderAllQuestions();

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
        "All questions appear on one scrollable page; use the palette to jump directly to any number.",
        "Your selections are saved on this device while you work and uploaded only when you submit.",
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

  if (!startBtn) {
    throw new Error("Exam start button is missing from exam.html (confirmStartBtn). Please refresh the page.");
  }
  startBtn.disabled = false;
  startBtn.addEventListener("click", async () => {
    setButtonLoading(startBtn, true);
    try {
      if (!state.profile && state.profilePromise) {
        state.profile = await state.profilePromise;
      }
      if (!hasValidGpa(state.profile) && !state.isAdmin) {
        setButtonLoading(startBtn, false);
        openGpaModal({
          required: true,
          onSave: async (calc) => {
            await saveStudentGpa(state.user.uid, calc);
            state.profile = { ...state.profile, gpa: calc };
          },
        });
        return;
      }
      const seed = generateSeed();
      const { order, optionMap } = buildAttemptOrder(
        state.questions,
        seed,
        false,
        false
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
      const wasPermDenied = extractInnerError(err).includes("Missing or insufficient permissions");
      if (wasPermDenied) {
        cacheClear(`exam_${state.examId}`);
        cacheClear("published_exams");
      }
      // If an attempt was already created in another tab, reload it seamlessly.
      const existing = await getAttempt(state.examId, state.user.uid, state.attempt?.id).catch(() => null);
      if (existing) {
        if (existing.status === "submitted") {
          location.replace(`./result.html?exam=${encodeURIComponent(state.examId)}`);
        } else {
          enterRunner(existing);
        }
        return;
      }
      // If cached exam metadata drifted (e.g. admin edited duration/marks), refresh and retry once.
      if (wasPermDenied) {
        const freshExam = await getExam(state.examId, false).catch(() => null);
        if (freshExam) {
          const oldMarks = getExamMarks(exam);
          const freshMarks = getExamMarks(freshExam);
          const metaChanged =
            Number(freshExam.durationMinutes) !== Number(exam.durationMinutes) ||
            freshMarks.marksPerQuestionMilli !== oldMarks.marksPerQuestionMilli ||
            freshMarks.negativeMarkingMilli !== oldMarks.negativeMarkingMilli ||
            freshMarks.totalMarksMilli !== oldMarks.totalMarksMilli;
          const freshWin = getExamWindowState(freshExam);
          if (metaChanged && (state.isAdmin || (freshExam.status === "published" && freshWin.open))) {
            try {
              const freshQuestions = await getExamQuestions(state.examId, freshExam, false);
              if (Array.isArray(freshQuestions) && freshQuestions.length) {
                state.exam = freshExam;
                state.questions = freshQuestions;
                state.qMap = new Map(freshQuestions.map((q) => [String(q.id), q]));
                cacheQuestionsLocally(state.examId, freshQuestions);
                const retrySeed = generateSeed();
                const retryOrder = buildAttemptOrder(
                  freshQuestions,
                  retrySeed,
                  false,
                  false
                );
                const created = await createAttemptAtomic({
                  exam: freshExam,
                  user: state.user,
                  isAdmin: state.isAdmin,
                  shuffleSeed: retrySeed,
                  order: retryOrder.order,
                  optionMap: retryOrder.optionMap,
                });
                enterRunner(created);
                return;
              }
            } catch (retryErr) {
              toast(formatError(retryErr), "danger", 6000);
              setButtonLoading(startBtn, false);
              return;
            }
          }
        }
      }
      toast(formatError(err), "danger", 6000);
      setButtonLoading(startBtn, false);
    }
  });
}

watchAuth({
  mode: "student",
  deferRelease: true,
  onReady: async ({ user, profile, profilePromise, isAdmin, release }) => {
    state.user = user;
    state.profile = profile;
    state.profilePromise = profilePromise;
    state.isAdmin = isAdmin;

    if (isAdmin) {
      document.querySelectorAll('#examErrorShell a[href="./index.html"], #examStartShell a[href="./index.html"]').forEach((link) => {
        link.setAttribute("href", "./index.html?view=student");
      });
    }

    const params = new URLSearchParams(location.search);
    const examId = (params.get("exam") || "").trim();
    if (!isValidDocId(examId)) {
      showError("Invalid exam link", "The requested exam identifier is missing or invalid.");
      release();
      return;
    }
    state.examId = examId;

    try {
      const cachedExam = getCachedExam(examId);
      const prefetchedQuestions = cachedExam
        ? getExamQuestions(examId, cachedExam).then(
            (data) => ({ ok: true, data }),
            (error) => ({ ok: false, error })
          )
        : null;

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
        release();
        return;
      }

      if (exam.status !== "published" && !isAdmin && !existingAttempt) {
        showError("Exam unavailable", "This exam is currently not published for students.");
        release();
        return;
      }

      let questions;
      const sameVersion = Boolean(
        cachedExam &&
          cachedExam.questionSource === exam.questionSource &&
          cachedExam.questionsPath === exam.questionsPath &&
          sanitizeCommitSha(cachedExam.questionsCommit) === sanitizeCommitSha(exam.questionsCommit) &&
          toMillis(cachedExam.updatedAt) === toMillis(exam.updatedAt)
      );
      if (prefetchedQuestions && sameVersion) {
        const outcome = await prefetchedQuestions;
        if (outcome.ok) {
          questions = outcome.data;
        } else if (extractInnerError(outcome.error).includes("Missing or insufficient permissions")) {
          cacheClear(`exam_${examId}`);
          cacheClear("published_exams");
          const freshExam = await getExam(examId, false);
          if (!freshExam) {
            showError("Exam not found", "This exam may have been removed by the administrator.");
            release();
            return;
          }
          if (freshExam.status !== "published" && !isAdmin && !existingAttempt) {
            showError("Exam unavailable", "This exam is currently not published for students.");
            release();
            return;
          }
          Object.assign(exam, freshExam);
          questions = await getExamQuestions(examId, freshExam, false);
        } else {
          throw outcome.error;
        }
      } else {
        questions = await getExamQuestions(examId, exam);
      }

      if (!Array.isArray(questions) || !questions.length) {
        showError("No questions yet", "This exam does not have any questions uploaded yet.");
        release();
        return;
      }

      state.exam = exam;
      state.questions = questions;
      state.qMap = new Map(questions.map((q) => [String(q.id), q]));
      cacheQuestionsLocally(examId, questions);

      if (existingAttempt?.status === "in_progress") {
        enterRunner(existingAttempt);
        release();
        // Sync server clock offset in the background; timer reads getClockOffset() on every tick.
        syncServerClockOnResume(examId, user.uid, existingAttempt.id);
        return;
      }

      showStartGate();
      release();

      // Enforce mandatory GPA before the student's first exam without blocking room load.
      const ensureGpaPrompt = (prof) => {
        if (state.running || state.isAdmin || !prof || hasValidGpa(prof) || document.querySelector(".modal-backdrop")) return;
        openGpaModal({
          required: true,
          onSave: async (calc) => {
            await saveStudentGpa(user.uid, calc);
            state.profile = { ...state.profile, gpa: calc };
          },
        });
      };
      if (profile) {
        ensureGpaPrompt(profile);
      } else if (profilePromise) {
        profilePromise.then((fresh) => {
          state.profile = fresh;
          ensureGpaPrompt(fresh);
        });
      }
    } catch (err) {
      showError("Could not load exam", formatError(err));
      release();
    }
  },
});

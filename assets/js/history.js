/**
 * Student attempt history page (history.html).
 * Lists all submitted and in-progress attempts with score splits and lazy rank lookup.
 */
import { getExamLeaderboard, listUserAttempts } from "./db.js?v=20261217-best-attempts-v4";
import { performSignOut, watchAuth } from "./guard.js";
import { sessionCacheGet } from "./state.js";
import { createEmptyState, renderHeader } from "./ui.js?v=20261220-theme-view-transition-v2";
import {
  $,
  LIMITS,
  el,
  formatDateTime,
  formatDuration,
  formatError,
  formatMilli,
} from "./utils.js?v=20261217-uppercase-am-pm";

function renderSkeletons(container) {
  const rows = [];
  for (let i = 0; i < 3; i += 1) {
    rows.push(
      el(
        "div",
        { class: "history-item", "aria-hidden": "true" },
        el(
          "div",
          { class: "stack-2", style: { flex: "1", minWidth: "220px" } },
          el("div", { class: "skeleton skeleton-line", style: { width: "110px" } }),
          el("div", { class: "skeleton skeleton-title" }),
          el("div", { class: "skeleton skeleton-line", style: { width: "45%" } })
        ),
        el("div", { class: "skeleton skeleton-btn" })
      )
    );
  }
  container.replaceChildren(...rows);
}

function updateBrowseLinks(isAdmin) {
  if (!isAdmin) return;
  document.querySelectorAll('.page-head a[href="./index.html"]').forEach((link) => {
    link.setAttribute("href", "./index.html?view=student");
  });
}

function renderAttemptsList(listEl, attempts, { uid, isAdmin, fetchRanks }) {
  if (!attempts.length) {
    listEl.replaceChildren(
      createEmptyState({
        title: "No exams taken yet",
        description: "Start any published exam from the home page. Completed papers stay archived here with your full question snapshot.",
        action: el("a", {
          href: isAdmin ? "./index.html?view=student" : "./index.html",
          class: "btn btn-primary btn-sm",
          text: "Browse exams",
        }),
      })
    );
    return;
  }

  /** @type {Map<string, HTMLElement[]>} */
  const rankNodesByExam = new Map();
  const attemptsByExam = new Map();
  for (const item of attempts) {
    const group = attemptsByExam.get(item.examId) || [];
    group.push(item);
    attemptsByExam.set(item.examId, group);
  }
  const attemptNumberById = new Map();
  for (const group of attemptsByExam.values()) {
    group.sort((a, b) => {
      const aTime = Number(a.startedAt?.toMillis?.() ?? a.startedAt ?? 0);
      const bTime = Number(b.startedAt?.toMillis?.() ?? b.startedAt ?? 0);
      return aTime - bTime;
    });
    group.forEach((item, index) => attemptNumberById.set(item.id, index + 1));
  }

  const cards = attempts.map((att) => {
    const isInProgress = att.status === "in_progress";
    const isGraded = Boolean(att.gradedAt);
    const chips = [];
    if (att.examSubject) {
      chips.push(el("span", { class: "chip-static chip-primary", text: att.examSubject }));
    }
    chips.push(el("span", { class: "chip-static", text: `Attempt ${attemptNumberById.get(att.id) || 1}` }));
    if (isInProgress) {
      chips.push(el("span", { class: "chip-static chip-warning", text: "In progress" }));
    } else if (att.scoreMismatch) {
      chips.push(el("span", { class: "chip-static chip-danger", text: "Mismatch flagged" }));
    } else if (isGraded) {
      chips.push(
        el("span", {
          class: att.verified ? "chip-static chip-success" : "chip-static",
          text: att.verified ? "Completed · Verified" : "Completed · Provisional",
        })
      );
    } else {
      chips.push(el("span", { class: "chip-static chip-primary", text: "Grading pending" }));
    }

    const metrics = el("div", { class: "history-metrics" });
    if (isInProgress) {
      const answered = Object.keys(att.answers || {}).filter((k) => Boolean(att.answers[k])).length;
      const total = Array.isArray(att.order) ? att.order.length : 0;
      metrics.append(
        el("div", { class: "history-metric" }, el("strong", { text: `${answered} / ${total}` }), el("span", { text: "Answered" })),
        el("div", { class: "history-metric" }, el("strong", { text: `${att.durationMinutes || LIMITS.DEFAULT_DURATION_MIN} min` }), el("span", { text: "Duration" }))
      );
    } else if (isGraded) {
      const maxTotalMilli = Number(att.maxTotalMilli || Number(att.totalMarksMilli || 90000) + LIMITS.MAX_GPA_MILLI);
      const examMaxMilli = Math.max(0, maxTotalMilli - LIMITS.MAX_GPA_MILLI);
      const cachedRows = sessionCacheGet(`lb_${att.examId}`, 120000);
      const cachedIdx = Array.isArray(cachedRows) ? cachedRows.findIndex((r) => r.uid === uid) : -1;
      const rankStrong = el("strong", { text: cachedIdx >= 0 ? `#${cachedIdx + 1}` : "—" });
      if (!rankNodesByExam.has(att.examId)) rankNodesByExam.set(att.examId, []);
      rankNodesByExam.get(att.examId).push(rankStrong);

      metrics.append(
        el("div", { class: "history-metric" }, el("strong", { text: `${formatMilli(att.examMarksMilli || 0, 2)}/${formatMilli(examMaxMilli)}` }), el("span", { text: "Exam" })),
        el("div", { class: "history-metric" }, el("strong", { text: `${formatMilli(att.gpaMarksMilli || 0, 2)}/10` }), el("span", { text: "GPA" })),
        el("div", { class: "history-metric" }, el("strong", { text: `${formatMilli(att.totalScoreMilli || 0, 2)}/${formatMilli(maxTotalMilli)}` }), el("span", { text: "Total" })),
        el("div", { class: "history-metric" }, el("strong", { text: `${Number(att.accuracy || 0).toFixed(1)}%` }), el("span", { text: "Accuracy" })),
        el("div", { class: "history-metric" }, el("strong", { text: formatDuration(att.timeTakenSeconds || 0) }), el("span", { text: "Time" })),
        el("div", { class: "history-metric" }, rankStrong, el("span", { text: "Rank" }))
      );
    }

    const actionBtn = isInProgress
      ? el("a", {
          href: `./exam.html?exam=${encodeURIComponent(att.examId)}`,
          class: "btn btn-primary btn-sm",
          text: "Resume exam",
        })
      : el("a", {
          href: `./result.html?exam=${encodeURIComponent(att.examId)}&attempt=${encodeURIComponent(att.id)}`,
          class: isGraded ? "btn btn-secondary btn-sm" : "btn btn-primary btn-sm",
          text: isGraded ? "View result" : "Finish & view",
        });

    return el(
      "article",
      { class: "history-item" },
      el(
        "div",
        { class: "stack-2", style: { minWidth: "220px", flex: "1" } },
        el("div", { class: "row-wrap", style: { gap: "6px" } }, ...chips),
        el("h3", { text: att.examTitle || att.examId }),
        el("span", {
          class: "text-xs muted",
          text: isInProgress
            ? `Started ${formatDateTime(att.startedAt)}`
            : `Submitted ${formatDateTime(att.submittedAt || att.startedAt)}`,
        })
      ),
      metrics,
      actionBtn
    );
  });

  listEl.replaceChildren(...cards);

  if (fetchRanks) {
    // Lazily populate ranks (capped to first 20 exams to conserve Firestore reads).
    const examIds = Array.from(rankNodesByExam.keys()).slice(0, 20);
    Promise.allSettled(
      examIds.map(async (examId) => {
        const rows = await getExamLeaderboard(examId);
        const idx = rows.findIndex((r) => r.uid === uid);
        const label = idx >= 0 ? `#${idx + 1}` : "—";
        for (const node of rankNodesByExam.get(examId) || []) {
          node.textContent = label;
        }
      })
    );
  }
}

let renderedCachedUid = "";

watchAuth({
  mode: "student",
  onHint: (hint) => {
    renderHeader($("siteHeader"), {
      user: hint,
      isAdmin: hint.isAdmin,
      active: "history",
      onSignOut: performSignOut,
    });
    updateBrowseLinks(hint.isAdmin);
    const listEl = $("historyList");
    const cached = sessionCacheGet(`user_attempts_${hint.uid}`, 180000);
    if (Array.isArray(cached)) {
      renderedCachedUid = hint.uid;
      renderAttemptsList(listEl, cached, { uid: hint.uid, isAdmin: hint.isAdmin, fetchRanks: false });
    } else {
      renderSkeletons(listEl);
    }
  },
  onReady: async ({ user, isAdmin }) => {
    renderHeader($("siteHeader"), {
      user,
      isAdmin,
      active: "history",
      onSignOut: performSignOut,
    });
    updateBrowseLinks(isAdmin);

    const listEl = $("historyList");
    const errEl = $("historyError");
    if (renderedCachedUid !== user.uid) {
      const cached = sessionCacheGet(`user_attempts_${user.uid}`, 180000);
      if (Array.isArray(cached)) {
        renderedCachedUid = user.uid;
        renderAttemptsList(listEl, cached, { uid: user.uid, isAdmin, fetchRanks: false });
      } else {
        renderSkeletons(listEl);
      }
    }

    try {
      const attempts = await listUserAttempts(user.uid);
      errEl.hidden = true;
      renderedCachedUid = user.uid;
      renderAttemptsList(listEl, attempts, { uid: user.uid, isAdmin, fetchRanks: true });
    } catch (err) {
      errEl.textContent = formatError(err);
      errEl.hidden = false;
      if (renderedCachedUid !== user.uid) {
        listEl.replaceChildren();
      }
    }
  },
});

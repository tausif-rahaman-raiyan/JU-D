/**
 * Leaderboard page (leaderboard.html).
 * Supports per-exam rankings and aggregated overall rankings across published exams.
 * Order: total score desc -> time taken asc -> submittedAt asc.
 */
import { getExamLeaderboard, listPublishedExams } from "./db.js?v=20261217-best-attempts-v4";
import { performSignOut, watchAuth } from "./guard.js";
import { cacheClear, sessionCacheGet } from "./state.js";
import {
  createAvatar,
  createEmptyState,
  icon,
  renderHeader,
  updateTabIndicator,
} from "./ui.js";
import {
  $,
  LIMITS,
  el,
  extractInnerError,
  formatDuration,
  formatError,
  formatMilli,
  isValidDocId,
  sanitizeName,
} from "./utils.js?v=20261217-uppercase-am-pm";

const MAX_OVERALL_EXAMS = 25;

const state = {
  user: null,
  isAdmin: false,
  scope: "exam",
  exams: [],
  selectedExamId: "",
  category: "all",
  loadToken: 0,
  renderedExamId: "",
  controlsWired: false,
};

function matchesCategory(exam, category) {
  if (!category || category === "all") return true;
  const value = `${exam.title || ""} ${exam.subject || ""}`.toLowerCase().replace(/[_-]+/g, " ");
  if (category === "previous") return /previous\s*year|pyq/.test(value);
  if (category === "botany") return /botany/.test(value);
  if (category === "zoology") return /zoology/.test(value);
  if (category === "chem1") return /chem(?:istry)?\s*(?:1st|first|1\b)|(?:1st|first|1\b).*chem/.test(value);
  if (category === "chem2") return /chem(?:istry)?\s*(?:2nd|second|2\b)|(?:2nd|second|2\b).*chem/.test(value);
  if (category === "iq") return /\biq\b|intelligence/.test(value);
  if (category === "bengali") return /bengali|bangla/.test(value);
  if (category === "english") return /english/.test(value);
  return true;
}

function getFilteredExams() {
  return state.exams.filter((exam) => matchesCategory(exam, state.category));
}

function renderRankCell(rank) {
  const cls = rank <= 3 ? `rank-cell rank-${rank}` : "rank-cell";
  return el(
    "span",
    { class: cls },
    rank <= 3 ? icon("medal", 16) : null,
    el("span", { text: `#${rank}` })
  );
}

function renderLoading() {
  $("pinnedMe").hidden = true;
  $("podiumGrid").hidden = true;
  $("boardRoot").replaceChildren(
    el(
      "div",
      { class: "card row", style: { justifyContent: "center", paddingBlock: "48px" } },
      el("div", { class: "spinner", "aria-hidden": "true" }),
      el("span", { class: "muted", text: "Loading rankings..." })
    )
  );
}

function renderPodium(items, mode) {
  const podium = $("podiumGrid");
  const top = items.slice(0, 3);
  if (!top.length) {
    podium.hidden = true;
    return;
  }
  const arranged = [top[2], top[0], top[1]].filter(Boolean);
  podium.replaceChildren(
    ...arranged.map((row) => {
      const rank = items.indexOf(row) + 1;
      const scoreLabel =
        mode === "exam"
          ? `${formatMilli(row.totalScoreMilli || 0, 2)} / ${formatMilli(row.maxTotalMilli || 100000)}`
          : `${formatMilli(row.totalSumMilli || 0, 2)} / ${formatMilli(row.maxSumMilli || 0)}`;
      const subLabel =
        mode === "exam"
          ? `Exam ${formatMilli(row.examMarksMilli || 0, 2)} + GPA ${formatMilli(row.gpaMarksMilli || 0, 2)} · ${formatDuration(row.timeTakenSeconds || 0)} · Best attempt ${row.bestAttemptNumber || 1} / ${row.attemptCount || 1}`
          : `${row.examsTaken} exam${row.examsTaken === 1 ? "" : "s"} · Avg ${formatMilli(row.avgMilli || 0, 2)} · ${formatDuration(row.timeSum || 0)}`;
      return el(
        "div",
        { class: `podium-card rank-${rank}-card` },
        renderRankCell(rank),
        createAvatar(row.name, row.avatarDataUrl || row.photoURL),
        el("strong", { class: "truncate", style: { maxWidth: "100%" }, text: sanitizeName(row.name) }),
        el("div", { class: "podium-score", text: scoreLabel }),
        el("span", { class: "text-xs muted tnum", text: subLabel })
      );
    })
  );
  podium.hidden = false;
}

function renderPerExamRows(examId, rows) {
  state.renderedExamId = examId;
  if (!rows.length) {
    $("pinnedMe").hidden = true;
    $("podiumGrid").hidden = true;
    $("boardRoot").replaceChildren(
      createEmptyState({
        title: "No submissions yet",
        description: "Be the first student to complete this exam and claim the top spot.",
        action: el("a", {
          href: `./exam.html?exam=${encodeURIComponent(examId)}`,
          class: "btn btn-primary btn-sm",
          text: "Open exam",
        }),
      })
    );
    return;
  }

  renderPodium(rows, "exam");
  $("pinnedMe").hidden = true;

    const myIdx = rows.findIndex((r) => r.uid === state.user.uid);
    const pinned = $("pinnedMe");
    if (myIdx >= 0) {
      const me = rows[myIdx];
      pinned.replaceChildren(
        el(
          "div",
          { class: "row-wrap" },
          renderRankCell(myIdx + 1),
          el("span", { text: `of ${rows.length} — Your score:` }),
          el("strong", {
            class: "mono tnum",
            text: `${formatMilli(me.totalScoreMilli, 2)} / ${formatMilli(me.maxTotalMilli || 100000)}`,
          }),
          el("span", {
            class: "text-xs muted mono tnum",
            text: `(Exam ${formatMilli(me.examMarksMilli, 2)} + GPA ${formatMilli(me.gpaMarksMilli, 2)} · ${formatDuration(me.timeTakenSeconds)} · Best attempt ${me.bestAttemptNumber || 1} / ${me.attemptCount || 1})`,
          })
        ),
        el("a", {
          href: `./result.html?exam=${encodeURIComponent(examId)}`,
          class: "btn btn-secondary btn-sm",
          text: "View my result",
        })
      );
      pinned.hidden = true;
    } else {
      pinned.hidden = true;
    }

    const remainingRows = rows.slice(3);
    const tbody = el(
      "tbody",
      {},
      ...remainingRows.map((row, idx) => {
        const isMe = row.uid === state.user.uid;
        const maxTotal = Number(row.maxTotalMilli || Number(row.totalMarksMilli || 90000) + LIMITS.MAX_GPA_MILLI);
        const examMax = Number(row.totalMarksMilli || Math.max(0, maxTotal - LIMITS.MAX_GPA_MILLI));
        return el(
          "tr",
          { class: isMe ? "is-me" : "" },
          el("td", {}, renderRankCell(idx + 4)),
          el(
            "td",
            {},
            el(
              "div",
              { class: "user-cell" },
              createAvatar(row.name, row.avatarDataUrl || row.photoURL),
              el("span", { class: "font-semibold truncate", text: sanitizeName(row.name) }),
              isMe ? el("span", { class: "chip-static chip-primary", text: "You" }) : null
            )
          ),
          el("td", { class: "mono tnum", text: `${formatMilli(row.examMarksMilli || 0, 2)} / ${formatMilli(examMax)}` }),
          el("td", { class: "mono tnum", text: `${formatMilli(row.gpaMarksMilli || 0, 2)} / 10` }),
          el("td", { class: "mono tnum font-semibold", text: `${formatMilli(row.totalScoreMilli || 0, 2)} / ${formatMilli(maxTotal)}` }),
          el("td", { class: "mono tnum text-xs muted", text: `${row.correct || 0} / ${row.wrong || 0}` }),
          el("td", { class: "mono tnum", text: `Attempt ${row.bestAttemptNumber || 1} / ${row.attemptCount || 1}` }),
          el("td", { class: "mono tnum text-xs", text: formatDuration(row.timeTakenSeconds || 0) }),
          el(
            "td",
            {},
            el("span", {
              class: row.verified ? "chip-static chip-success" : "chip-static",
              text: row.verified ? "Verified" : "Provisional",
            })
          )
        );
      })
    );

    $("boardRoot").replaceChildren(
      ...(remainingRows.length ? [el(
        "div",
        { class: "table-wrap" },
        el(
          "table",
          { class: "data-table" },
          el(
            "thead",
            {},
            el(
              "tr",
              {},
              el("th", { text: "Rank" }),
              el("th", { text: "Student" }),
              el("th", { text: "Exam" }),
              el("th", { text: "GPA" }),
              el("th", { text: "Total" }),
              el("th", { text: "C / W" }),
              el("th", { text: "Best attempt" }),
              el("th", { text: "Time" }),
              el("th", { text: "Status" })
            )
          ),
          tbody
        )
      )] : [])
    );
}

async function loadPerExam(examId) {
  const token = ++state.loadToken;
  const errEl = $("boardError");
  errEl.hidden = true;
  const cached = sessionCacheGet(`lb_${examId}`, 45000);
  if (Array.isArray(cached)) {
    if (state.renderedExamId !== examId) {
      renderPerExamRows(examId, cached);
    }
  } else if (state.renderedExamId !== examId) {
    renderLoading();
  }

  try {
    const rows = await getExamLeaderboard(examId);
    if (token !== state.loadToken) return;
    renderPerExamRows(examId, rows);
  } catch (err) {
    if (token !== state.loadToken) return;
    if (extractInnerError(err).includes("Missing or insufficient permissions")) {
      cacheClear("published_exams");
    }
    errEl.textContent = formatError(err);
    errEl.hidden = false;
    if (state.renderedExamId !== examId) {
      $("boardRoot").replaceChildren();
      $("pinnedMe").hidden = true;
      $("podiumGrid").hidden = true;
    }
  }
}

async function loadOverall() {
  const token = ++state.loadToken;
  state.renderedExamId = "";
  const errEl = $("boardError");
  errEl.hidden = true;
  renderLoading();

  const filteredExams = getFilteredExams();
  const slice = filteredExams.slice(0, MAX_OVERALL_EXAMS);
  if (!slice.length) {
    $("boardRoot").replaceChildren(
      createEmptyState({
        title: "No published exams yet",
        description: "Overall rankings will appear once students complete published exams.",
      })
    );
    return;
  }

  try {
    const settled = await Promise.allSettled(slice.map((e) => getExamLeaderboard(e.id)));
    if (token !== state.loadToken) return;

    const byUser = new Map();
    settled.forEach((res) => {
      if (res.status !== "fulfilled") return;
      for (const row of res.value) {
        const uid = row.uid || row.id;
        let agg = byUser.get(uid);
        if (!agg) {
          agg = {
            uid,
            name: row.name || "Student",
            photoURL: row.photoURL || null,
            avatarDataUrl: row.avatarDataUrl || null,
            avatarDataUrl: row.avatarDataUrl || null,
            examsTaken: 0,
            totalSumMilli: 0,
            maxSumMilli: 0,
            examSumMilli: 0,
            gpaSumMilli: 0,
            timeSum: 0,
          };
          byUser.set(uid, agg);
        }
        agg.examsTaken += 1;
        agg.totalSumMilli += Number(row.totalScoreMilli || 0);
        agg.maxSumMilli += Number(row.maxTotalMilli || 100000);
        agg.examSumMilli += Number(row.examMarksMilli || 0);
        agg.gpaSumMilli += Number(row.gpaMarksMilli || 0);
        agg.timeSum += Number(row.timeTakenSeconds || 0);
        if (row.photoURL && !agg.photoURL) agg.photoURL = row.photoURL;
        if (row.avatarDataUrl && !agg.avatarDataUrl) agg.avatarDataUrl = row.avatarDataUrl;
        if (row.avatarDataUrl && !agg.avatarDataUrl) agg.avatarDataUrl = row.avatarDataUrl;
      }
    });

    const rows = Array.from(byUser.values())
      .map((agg) => ({
        ...agg,
        avgMilli: agg.examsTaken > 0 ? Math.round(agg.totalSumMilli / agg.examsTaken) : 0,
      }))
      .sort((a, b) => {
        if (b.totalSumMilli !== a.totalSumMilli) return b.totalSumMilli - a.totalSumMilli;
        if (a.timeSum !== b.timeSum) return a.timeSum - b.timeSum;
        if (b.examsTaken !== a.examsTaken) return b.examsTaken - a.examsTaken;
        return sanitizeName(a.name).localeCompare(sanitizeName(b.name));
      });

    if (!rows.length) {
      $("pinnedMe").hidden = true;
      $("podiumGrid").hidden = true;
      $("boardRoot").replaceChildren(
        createEmptyState({
          title: "No overall entries yet",
          description: "Complete an exam to appear on the overall leaderboard.",
        })
      );
      return;
    }

    renderPodium(rows, "overall");
    $("pinnedMe").hidden = true;

    const myIdx = rows.findIndex((r) => r.uid === state.user.uid);
    const pinned = $("pinnedMe");
    if (myIdx >= 0) {
      const me = rows[myIdx];
      pinned.replaceChildren(
        el(
          "div",
          { class: "row-wrap" },
          renderRankCell(myIdx + 1),
          el("span", { text: `of ${rows.length} — Combined total:` }),
          el("strong", {
            class: "mono tnum",
            text: `${formatMilli(me.totalSumMilli, 2)} / ${formatMilli(me.maxSumMilli)}`,
          }),
          el("span", {
            class: "text-xs muted mono tnum",
            text: `(${me.examsTaken} exam${me.examsTaken === 1 ? "" : "s"} · Avg ${formatMilli(me.avgMilli, 2)})`,
          })
        )
      );
      pinned.hidden = true;
    } else {
      pinned.hidden = true;
    }

    const remainingRows = rows.slice(3);
    const tbody = el(
      "tbody",
      {},
      ...remainingRows.map((row, idx) => {
        const isMe = row.uid === state.user.uid;
        return el(
          "tr",
          { class: isMe ? "is-me" : "" },
          el("td", {}, renderRankCell(idx + 4)),
          el(
            "td",
            {},
            el(
              "div",
              { class: "user-cell" },
              createAvatar(row.name, row.avatarDataUrl || row.photoURL),
              el("span", { class: "font-semibold truncate", text: sanitizeName(row.name) }),
              isMe ? el("span", { class: "chip-static chip-primary", text: "You" }) : null
            )
          ),
          el("td", { class: "mono tnum", text: String(row.examsTaken) }),
          el("td", { class: "mono tnum font-semibold", text: `${formatMilli(row.totalSumMilli, 2)} / ${formatMilli(row.maxSumMilli)}` }),
          el("td", { class: "mono tnum", text: formatMilli(row.avgMilli, 2) }),
          el("td", { class: "mono tnum text-xs", text: formatDuration(row.timeSum) })
        );
      })
    );

    const children = [];
    if (state.exams.length > MAX_OVERALL_EXAMS) {
      children.push(
        el("p", {
          class: "text-xs muted mb-3",
          style: { marginBottom: "12px" },
          text: `Aggregated across the most recent ${MAX_OVERALL_EXAMS} published exams.`,
        })
      );
    }
    if (remainingRows.length) children.push(
      el(
        "div",
        { class: "table-wrap" },
        el(
          "table",
          { class: "data-table" },
          el(
            "thead",
            {},
            el(
              "tr",
              {},
              el("th", { text: "Rank" }),
              el("th", { text: "Student" }),
              el("th", { text: "Exams" }),
              el("th", { text: "Combined Total" }),
              el("th", { text: "Avg Score" }),
              el("th", { text: "Total Time" })
            )
          ),
          tbody
        )
      )
    );
    $("boardRoot").replaceChildren(...children);
  } catch (err) {
    if (token !== state.loadToken) return;
    errEl.textContent = formatError(err);
    errEl.hidden = false;
    $("boardRoot").replaceChildren();
  }
}

function setScope(scope) {
  state.scope = scope;
  const tablist = $("boardTabs");
  tablist.querySelectorAll("[data-board-tab]").forEach((btn) => {
    btn.setAttribute("aria-selected", String(btn.getAttribute("data-board-tab") === scope));
  });
  updateTabIndicator(tablist);

  const select = $("examSelect");
  const categorySelect = $("categorySelect");
  categorySelect.hidden = false;
  select.hidden = getFilteredExams().length === 0;
  if (scope === "exam") {
    if (state.selectedExamId) {
      loadPerExam(state.selectedExamId);
    } else {
      $("pinnedMe").hidden = true;
      $("podiumGrid").hidden = true;
      $("boardRoot").replaceChildren(
        createEmptyState({
          title: "No published exams yet",
          description: "Once an administrator publishes an exam, its leaderboard will appear here.",
        })
      );
    }
  } else {
    select.hidden = true;
    loadOverall();
  }
}

function populateExamSelect(exams) {
  state.exams = exams;
  const requested = new URLSearchParams(location.search).get("exam") || "";
  if (isValidDocId(requested) && exams.some((e) => e.id === requested)) {
    state.selectedExamId = requested;
  } else if (!exams.some((e) => e.id === state.selectedExamId)) {
    state.selectedExamId = exams[0]?.id || "";
  }
  const select = $("examSelect");
  const filtered = getFilteredExams();
  if (!filtered.some((e) => e.id === state.selectedExamId)) {
    state.selectedExamId = filtered[0]?.id || "";
  }
  select.replaceChildren(
    ...filtered.map((exam) =>
      el("option", {
        value: exam.id,
        selected: exam.id === state.selectedExamId,
        text: `${exam.title} (${exam.subject || "General"})`,
      })
    )
  );
  select.hidden = state.scope !== "exam" || filtered.length === 0;
}

function wireControlsOnce() {
  if (state.controlsWired) return;
  state.controlsWired = true;
  const tablist = $("boardTabs");
  tablist.querySelectorAll("[data-board-tab]").forEach((btn) => {
    btn.addEventListener("click", () => setScope(btn.getAttribute("data-board-tab")));
  });
  window.addEventListener("resize", () => updateTabIndicator(tablist));

  const categorySelect = $("categorySelect");
  categorySelect.addEventListener("change", () => {
    state.category = categorySelect.value;
    populateExamSelect(state.exams);
    if (state.scope === "exam") {
      if (state.selectedExamId) loadPerExam(state.selectedExamId);
      else {
        $("pinnedMe").hidden = true;
        $("podiumGrid").hidden = true;
        $("boardRoot").replaceChildren(createEmptyState({
          title: "No exams in this category",
          description: "Choose another category to see its published exams.",
        }));
      }
    } else {
      loadOverall();
    }
  });

  const select = $("examSelect");
  select.addEventListener("change", () => {
    state.selectedExamId = select.value;
    const url = new URL(location.href);
    url.searchParams.set("exam", select.value);
    history.replaceState(null, "", url.toString());
    setScope("exam");
  });
}

watchAuth({
  mode: "student",
  onHint: (hint) => {
    state.user = hint;
    state.isAdmin = hint.isAdmin;
    renderHeader($("siteHeader"), {
      user: hint,
      isAdmin: hint.isAdmin,
      active: "leaderboard",
      onSignOut: performSignOut,
    });
    requestAnimationFrame(() => updateTabIndicator($("boardTabs")));
    const cachedExams = sessionCacheGet("published_exams", 180000);
    if (Array.isArray(cachedExams) && cachedExams.length) {
      populateExamSelect(cachedExams);
      const cachedRows = state.selectedExamId ? sessionCacheGet(`lb_${state.selectedExamId}`, 120000) : null;
      if (Array.isArray(cachedRows)) {
        renderPerExamRows(state.selectedExamId, cachedRows);
        return;
      }
    }
    renderLoading();
  },
  onReady: async ({ user, isAdmin }) => {
    const prevUid = state.user?.uid;
    state.user = user;
    state.isAdmin = isAdmin;
    if (prevUid && prevUid !== user.uid) {
      state.renderedExamId = "";
    }

    renderHeader($("siteHeader"), {
      user,
      isAdmin,
      active: "leaderboard",
      onSignOut: performSignOut,
    });
    wireControlsOnce();

    if (!state.renderedExamId) {
      renderLoading();
    }
    try {
      const exams = await listPublishedExams();
      populateExamSelect(exams);
      requestAnimationFrame(() => updateTabIndicator($("boardTabs")));
      setScope(state.scope);
    } catch (err) {
      $("boardError").textContent = formatError(err);
      $("boardError").hidden = false;
      if (!state.renderedExamId) {
        $("boardRoot").replaceChildren();
      }
    }
  },
});

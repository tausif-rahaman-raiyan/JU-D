/**
 * Admin Console controller (admin.html).
 * Restricted to the verified administrator account via guard.js and Firestore Rules.
 * Tabs: Dashboard, Exams, Create/Edit Exam (upload/paste/manual + live validator),
 * Attempts (search, filter, sort, pagination, recalculate & verify, CSV export, reset),
 * Students (search, edit GPA even after lock, CSV export).
 */
import {
  adminSaveVerifiedGrade,
  adminUpdateStudentGpa,
  buildPublicRepoPayload,
  deleteExamCascade,
  duplicateExam,
  getAttempt,
  getExam,
  getExamKeys,
  getExamQuestions,
  listAllAttempts,
  listAllExams,
  listAllUsers,
  resetStudentAttempt,
  saveExamWithQuestions,
  setExamStatus,
  saveExamDisplayOrder,
} from "./db.js?v=20261220-display-order-v2";
import {
  connectGitHubWithFirebase,
  deleteRepoExamFile,
  disconnectGitHub,
  getGitHubState,
  isGitHubReady,
  listRepoExamFiles,
  onGitHubStateChange,
  probeGitHubStatus,
  readRepoExamFile,
  uploadRepoExamFile,
  localizeQuestionImages,
} from "./github.js";
import { buildLeaderboardPayload, gradeAttempt, hasScoreMismatch } from "./grading.js";
import { performSignOut, watchAuth } from "./guard.js";
import { sessionCacheGet, sessionCacheSet } from "./state.js";
import {
  confirmModal,
  createAvatar,
  createEmptyState,
  icon,
  openGpaModal,
  openModal,
  renderHeader,
  setButtonLoading,
  toast,
  updateTabIndicator,
} from "./ui.js?v=20261220-theme-view-transition-v2";
import {
  $,
  LIMITS,
  OPTION_KEYS,
  SUBJECTS,
  csvCell,
  downloadFile,
  el,
  formatDateTime,
  formatDuration,
  formatError,
  formatMilli,
  getExamMarks,
  hasValidGpa,
  isValidDocId,
  sanitizeCommitSha,
  sanitizeHttpUrl,
  sanitizeName,
  slugifyExamId,
  toDatetimeLocalValue,
  toMilli,
  toMillis,
} from "./utils.js?v=20261217-previous-year-question-v1";
import { buildTemplateJson, parseAndValidateJsonText, validateQuestions } from "./validator.js";

function createBlankEditor() {
  return {
    editingId: null,
    customId: "",
    customIdTouched: false,
    questionSource: "repo", // repo | firestore
    originalQuestionSource: "repo",
    title: "",
    description: "",
    subject: SUBJECTS[0],
    durationMinutes: String(LIMITS.DEFAULT_DURATION_MIN),
    expectedCount: "",
    marksPerQuestion: "1.125",
    negativeMarking: "0.20",
    startAt: "",
    endAt: "",
    shuffleQuestions: true,
    shuffleOptions: true,
    status: "draft",
    instructions: "",
    inputMode: "paste", // paste | upload | manual
    pasteText: "",
    manualPage: 1,
    manualPageSize: 20,
    questions: [],
  };
}

const state = {
  user: null,
  activeTab: "dashboard",
  exams: [],
  attempts: [],
  users: [],
  examSearch: "",
  examSubject: "all",
  examStatus: "all",
  attemptSearch: "",
  attemptExam: "all",
  attemptSort: "newest",
  attemptPage: 1,
  attemptPageSize: 25,
  studentSearch: "",
  orderSubject: "all",
  orderStatus: "published",
  orderItems: [],
  editor: createBlankEditor(),
};

/** @type {(() => void) | null} */
let activeEditorSyncStorage = null;
let githubWatcherBound = false;

function statusChip(status) {
  if (status === "published") return el("span", { class: "chip-static chip-success", text: "Published" });
  if (status === "archived") return el("span", { class: "chip-static", text: "Archived" });
  return el("span", { class: "chip-static chip-warning", text: "Draft" });
}

function isFlaggedAttempt(att) {
  return Boolean(att.scoreMismatch || att.lateSubmit || att.autoSubmitted || Number(att.tabSwitchCount || 0) > 3);
}

function countFlags(att) {
  return (
    (att.scoreMismatch ? 4 : 0) +
    (att.lateSubmit ? 2 : 0) +
    (Number(att.tabSwitchCount || 0) > 3 ? 2 : Number(att.tabSwitchCount || 0) > 0 ? 1 : 0) +
    (att.autoSubmitted ? 1 : 0)
  );
}

function showAdminError(msg) {
  const banner = $("adminError");
  if (!banner) return;
  if (!msg) {
    banner.hidden = true;
    return;
  }
  banner.textContent = msg;
  banner.hidden = false;
}

async function refreshAllData() {
  showAdminError("");
  const [exams, attempts, users] = await Promise.all([
    listAllExams(),
    listAllAttempts(),
    listAllUsers(),
  ]);
  state.exams = exams;
  state.attempts = attempts;
  state.users = users;
  if (state.user?.uid) {
    const compactAttempts = attempts.map(({ questionsSnapshot: _q, ...rest }) => ({
      ...rest,
      _compact: true,
    }));
    sessionCacheSet("admin_data", {
      uid: state.user.uid,
      exams,
      attempts: compactAttempts,
      users,
    });
  }
}

function switchTab(tab) {
  if (tab !== "editor") activeEditorSyncStorage = null;
  state.activeTab = tab;
  const tablist = $("adminTabs");
  tablist.querySelectorAll("[data-admin-tab]").forEach((btn) => {
    btn.setAttribute("aria-selected", String(btn.getAttribute("data-admin-tab") === tab));
  });
  updateTabIndicator(tablist);
  renderActiveTab();
}

function nextUniqueQuestionId(questions) {
  const used = new Set(questions.map((q) => String(q.id || "").trim()));
  let n = questions.length + 1;
  while (used.has(`q${n}`) || used.has(String(n))) n += 1;
  return `q${n}`;
}

function extractRawQuestionsFromPayload(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.questions)) return payload.questions;
  return null;
}

function mergeQuestionsWithKeys(rawList, keys, fallbackSubject) {
  let missingKeyCount = 0;
  const merged = rawList.map((q, idx) => {
    const qid = q?.id !== undefined && q?.id !== null ? String(q.id).trim() : `q${idx + 1}`;
    const keyEntry = keys.get(qid);
    const rawAns = typeof keyEntry?.answer === "string" ? keyEntry.answer.trim().toUpperCase() : "";
    const answer = OPTION_KEYS.includes(rawAns) ? rawAns : "";
    if (!answer) missingKeyCount += 1;
    return {
      id: qid,
      question: typeof q?.question === "string" ? q.question : "",
      options: {
        A: typeof q?.options?.A === "string" ? q.options.A : "",
        B: typeof q?.options?.B === "string" ? q.options.B : "",
        C: typeof q?.options?.C === "string" ? q.options.C : "",
        D: typeof q?.options?.D === "string" ? q.options.D : "",
      },
      answer,
      explanation: typeof keyEntry?.explanation === "string" ? keyEntry.explanation : "",
      image: sanitizeHttpUrl(Array.isArray(q?.image) ? q.image[0] : q?.image) || "",
      images: (Array.isArray(q?.image) ? q.image : Array.isArray(q?.images) ? q.images : []).map(sanitizeHttpUrl).filter(Boolean),
      optionImages: Object.fromEntries(["A", "B", "C", "D"].map((key) => [key, (Array.isArray(q?.optionImages?.[key]) ? q.optionImages[key] : q?.optionImages?.[key] ? [q.optionImages[key]] : []).map(sanitizeHttpUrl).filter(Boolean)])),
      subject: typeof q?.subject === "string" && q.subject.trim() ? q.subject.trim() : fallbackSubject || SUBJECTS[0],
    };
  });
  return { merged, missingKeyCount };
}

async function openExamForEdit(examId) {
  const root = $("adminRoot");
  root.replaceChildren(
    el(
      "div",
      { class: "card row", style: { justifyContent: "center", paddingBlock: "48px" } },
      el("div", { class: "spinner", "aria-hidden": "true" }),
      el("span", { class: "muted", text: "Loading exam and question bank..." })
    )
  );
  try {
    const [exam, keys] = await Promise.all([
      getExam(examId, false),
      getExamKeys(examId),
    ]);
    if (!exam) {
      toast("Exam not found.", "danger");
      renderActiveTab();
      return;
    }
    const isRepo = exam.questionSource === "repo";
    let questions = [];
    let repoMissing = false;

    if (isRepo) {
      // Read live from GitHub API first so edits immediately after a commit never see stale CDN data.
      const ghFile = await readRepoExamFile(exam.id, state.user).catch(() => null);
      const liveList = ghFile?.exists ? extractRawQuestionsFromPayload(ghFile.payload) : null;
      if (liveList && liveList.length) {
        questions = liveList;
      }
    }

    if (!questions.length) {
      try {
        questions = await getExamQuestions(examId, exam, false);
      } catch (qErr) {
        if (isRepo) {
          repoMissing = true;
          toast(
            `Could not fetch data/exams/${exam.id}.json yet. Re-import the JSON file or load it from GitHub before saving.`,
            "warning",
            6500
          );
        } else {
          throw qErr;
        }
      }
    }

    const marks = getExamMarks(exam);
    const { merged, missingKeyCount } = mergeQuestionsWithKeys(questions, keys, exam.subject || SUBJECTS[0]);
    if (missingKeyCount > 0) {
      toast(
        `${missingKeyCount} question${missingKeyCount === 1 ? " is" : "s are"} missing an answer key. Select the correct option (A–D) before saving.`,
        "warning",
        6500
      );
    }

    state.editor = {
      editingId: exam.id,
      customId: exam.id,
      customIdTouched: true,
      questionSource: isRepo ? "repo" : "firestore",
      originalQuestionSource: isRepo ? "repo" : "firestore",
      title: exam.title || "",
      description: exam.description || "",
      subject: SUBJECTS.includes(exam.subject) ? exam.subject : SUBJECTS[0],
      durationMinutes: String(exam.durationMinutes || LIMITS.DEFAULT_DURATION_MIN),
      expectedCount: "",
      marksPerQuestion: formatMilli(marks.marksPerQuestionMilli),
      negativeMarking: formatMilli(marks.negativeMarkingMilli),
      startAt: toDatetimeLocalValue(exam.startAt),
      endAt: toDatetimeLocalValue(exam.endAt),
      shuffleQuestions: exam.shuffleQuestions !== false,
      shuffleOptions: exam.shuffleOptions !== false,
      status: exam.status || "draft",
      instructions: Array.isArray(exam.instructions) ? exam.instructions.join("\n") : "",
      inputMode: repoMissing ? "upload" : "manual",
      pasteText: merged.length
        ? JSON.stringify({ exam: { id: exam.id, title: exam.title, subject: exam.subject }, questions: merged }, null, 2)
        : "",
      manualPage: 1,
      manualPageSize: 20,
      questions: merged,
    };
    switchTab("editor");
  } catch (err) {
    toast(formatError(err), "danger");
    renderActiveTab();
  }
}

function openGitHubFilePickerModal() {
  const gh = getGitHubState();
  const searchInput = el("input", {
    type: "search",
    class: "input",
    placeholder: "Filter files in data/exams/...",
    "aria-label": "Filter GitHub exam files",
    hidden: true,
  });
  const listHost = el("div", { class: "stack-3" });
  let files = [];
  let modal = null;

  const drawList = () => {
    const q = searchInput.value.trim().toLowerCase();
    const filtered = files.filter((f) => !q || f.id.toLowerCase().includes(q) || f.name.toLowerCase().includes(q));
    if (!filtered.length) {
      listHost.replaceChildren(
        el("div", {
          class: "banner banner-info text-sm",
          text: files.length ? "No files match your filter." : "No JSON files found under data/exams/ in this repository yet.",
        })
      );
      return;
    }

    const linkedIds = new Set(state.exams.map((e) => e.id));
    listHost.replaceChildren(
      el(
        "div",
        { class: "table-wrap", style: { maxHeight: "340px", overflowY: "auto" } },
        el(
          "table",
          { class: "data-table" },
          el(
            "thead",
            {},
            el("tr", {}, el("th", { text: "File" }), el("th", { text: "Size" }), el("th", { text: "Status" }), el("th", { text: "Action" }))
          ),
          el(
            "tbody",
            {},
            ...filtered.map((file) => {
              const isLinked = linkedIds.has(file.id);
              const sizeKb = `${Math.max(1, Math.round(Number(file.size || 0) / 1024))} KB`;
              const actionBtn = el("button", {
                type: "button",
                class: isLinked ? "btn btn-primary btn-sm" : "btn btn-secondary btn-sm",
                onClick: async () => {
                  if (isLinked) {
                    if (modal) modal.close();
                    await openExamForEdit(file.id);
                    return;
                  }
                  setButtonLoading(actionBtn, true);
                  try {
                    const [ghFile, keys] = await Promise.all([
                      readRepoExamFile(file.id, state.user),
                      getExamKeys(file.id).catch(() => new Map()),
                    ]);
                    if (!ghFile?.exists) {
                      throw new Error(`${file.path} was not found on GitHub.`);
                    }
                    const rawList = extractRawQuestionsFromPayload(ghFile.payload);
                    if (!rawList || !rawList.length) {
                      throw new Error(`${file.path} does not contain a valid questions array.`);
                    }
                    const exMeta = ghFile.payload?.exam && typeof ghFile.payload.exam === "object" ? ghFile.payload.exam : {};
                    const subj = SUBJECTS.includes(exMeta.subject) ? exMeta.subject : SUBJECTS[0];
                    const { merged, missingKeyCount } = mergeQuestionsWithKeys(rawList, keys, subj);

                    const next = createBlankEditor();
                    next.customId = file.id;
                    next.customIdTouched = true;
                    next.questionSource = "repo";
                    next.originalQuestionSource = "repo";
                    next.title = typeof exMeta.title === "string" && exMeta.title.trim() ? exMeta.title.trim() : file.id;
                    next.description = typeof exMeta.description === "string" ? exMeta.description.trim() : "";
                    next.subject = subj;
                    if (Number.isInteger(Number(exMeta.durationMinutes)) && Number(exMeta.durationMinutes) >= 1) {
                      next.durationMinutes = String(exMeta.durationMinutes);
                    }
                    if (Number.isFinite(Number(exMeta.marksPerQuestion)) && Number(exMeta.marksPerQuestion) > 0) {
                      next.marksPerQuestion = String(exMeta.marksPerQuestion);
                    }
                    if (Number.isFinite(Number(exMeta.negativeMarking)) && Number(exMeta.negativeMarking) >= 0) {
                      next.negativeMarking = String(exMeta.negativeMarking);
                    }
                    if (typeof exMeta.shuffleQuestions === "boolean") next.shuffleQuestions = exMeta.shuffleQuestions;
                    if (typeof exMeta.shuffleOptions === "boolean") next.shuffleOptions = exMeta.shuffleOptions;
                    if (Array.isArray(exMeta.instructions)) {
                      next.instructions = exMeta.instructions.filter((s) => typeof s === "string").join("\n");
                    }
                    next.questions = merged;
                    next.inputMode = "manual";
                    next.pasteText = JSON.stringify({ exam: { id: file.id, title: next.title, subject: next.subject }, questions: merged }, null, 2);

                    state.editor = next;
                    if (modal) modal.close();
                    renderEditor();
                    toast(
                      missingKeyCount > 0
                        ? `Loaded ${merged.length} questions from ${file.path}. Answer keys are missing for ${missingKeyCount} question${missingKeyCount === 1 ? "" : "s"} — select answers before saving.`
                        : `Loaded ${merged.length} questions from ${file.path} with matching answer keys.`,
                      missingKeyCount > 0 ? "warning" : "success",
                      6500
                    );
                  } catch (err) {
                    toast(formatError(err), "danger", 6000);
                    setButtonLoading(actionBtn, false);
                  }
                },
              }, el("span", { class: "btn-label", text: isLinked ? "Edit" : "Import" }));

              return el(
                "tr",
                {},
                el(
                  "td",
                  {},
                  el("div", { class: "font-semibold mono text-xs", text: file.id }),
                  el("div", { class: "text-xs muted", text: file.path })
                ),
                el("td", { class: "mono text-xs muted tnum", text: sizeKb }),
                el("td", {}, el("span", { class: isLinked ? "chip-static chip-success" : "chip-static chip-warning", text: isLinked ? "In Firebase" : "Repo only" })),
                el("td", {}, actionBtn)
              );
            })
          )
        )
      )
    );
  };

  const loadFiles = async () => {
    if (searchInput) searchInput.hidden = true;
    listHost.replaceChildren(
      el(
        "div",
        { class: "row", style: { justifyContent: "center", paddingBlock: "28px", gap: "10px" } },
        el("div", { class: "spinner", "aria-hidden": "true" }),
        el("span", { class: "muted text-sm", text: "Loading data/exams/ from GitHub..." })
      )
    );
    try {
      files = await listRepoExamFiles(state.user);
      if (searchInput) searchInput.hidden = files.length === 0;
      drawList();
    } catch (err) {
      const hint = !isGitHubReady() && getGitHubState().mode === "static"
        ? " Connect GitHub in the editor for authenticated access."
        : "";
      listHost.replaceChildren(
        el(
          "div",
          { class: "banner banner-danger text-sm", style: { justifyContent: "space-between", flexWrap: "wrap", gap: "8px" } },
          el("span", { text: `${formatError(err)}${hint}` }),
          el("button", { type: "button", class: "btn btn-secondary btn-sm", text: "Retry", onClick: () => loadFiles() })
        )
      );
    }
  };

  searchInput.oninput = () => drawList();

  const content = el(
    "div",
    { class: "stack-3" },
    el("p", {
      class: "text-xs muted",
      text: `Repository: ${gh.repoFull} (branch: ${gh.branch}). Pick an existing file to edit or import into the editor.`,
    }),
    searchInput,
    listHost
  );

  modal = openModal({
    title: "Load exam from GitHub",
    content,
    actions: [
      el("button", { type: "button", class: "btn btn-ghost", text: "Refresh list", onClick: () => loadFiles() }),
      el("button", { type: "button", class: "btn btn-secondary", text: "Close", onClick: () => modal.close() }),
    ],
  });
  loadFiles();
}

/* ==================== DASHBOARD TAB ==================== */
function renderDashboard() {
  const published = state.exams.filter((e) => e.status === "published").length;
  const students = state.users.filter((u) => u.role !== "admin").length;
  const flagged = state.attempts.filter(isFlaggedAttempt).length;

  const kpis = el(
    "div",
    { class: "kpi-grid" },
    el("div", { class: "kpi-card" }, el("span", { text: "Total Exams" }), el("strong", { text: String(state.exams.length) })),
    el("div", { class: "kpi-card" }, el("span", { text: "Published Exams" }), el("strong", { text: String(published) })),
    el("div", { class: "kpi-card" }, el("span", { text: "Students" }), el("strong", { text: String(students) })),
    el("div", { class: "kpi-card" }, el("span", { text: "Total Attempts" }), el("strong", { text: String(state.attempts.length) })),
    el("div", { class: "kpi-card" }, el("span", { text: "Flagged Attempts" }), el("strong", { text: String(flagged) }))
  );

  const recentExams = state.exams.slice(0, 5);
  const examsCard = el(
    "section",
    { class: "card stack-4" },
    el(
      "div",
      { class: "row-between" },
      el("h2", { text: "Recent Exams" }),
      el("button", { type: "button", class: "btn btn-ghost btn-sm", text: "View all", onClick: () => switchTab("exams") })
    ),
    recentExams.length
      ? el(
          "div",
          { class: "table-wrap" },
          el(
            "table",
            { class: "data-table" },
            el(
              "thead",
              {},
              el("tr", {}, el("th", { text: "Title" }), el("th", { text: "Subject" }), el("th", { text: "Format" }), el("th", { text: "Status" }), el("th", { text: "Action" }))
            ),
            el(
              "tbody",
              {},
              ...recentExams.map((exam) => {
                const m = getExamMarks(exam);
                return el(
                  "tr",
                  {},
                  el("td", { class: "font-semibold", text: exam.title }),
                  el("td", {}, el("span", { class: "chip-static chip-primary", text: exam.subject || "—" })),
                  el("td", { class: "mono text-xs muted tnum", text: `${m.totalQuestions} Q · ${formatMilli(m.totalMarksMilli)} marks · ${exam.durationMinutes} min` }),
                  el("td", {}, statusChip(exam.status)),
                  el("td", {}, el("button", { type: "button", class: "btn btn-secondary btn-sm", text: "Edit", onClick: () => openExamForEdit(exam.id) }))
                );
              })
            )
          )
        )
      : createEmptyState({
          title: "No exams yet",
          description: "Create your first exam using the JSON uploader, paste box, or manual editor.",
          action: el("button", {
            type: "button",
            class: "btn btn-primary btn-sm",
            text: "Create Exam",
            onClick: () => {
              state.editor = createBlankEditor();
              switchTab("editor");
            },
          }),
        })
  );

  const recentAttempts = state.attempts.slice(0, 5);
  const attemptsCard = el(
    "section",
    { class: "card stack-4" },
    el(
      "div",
      { class: "row-between" },
      el("h2", { text: "Recent Attempts" }),
      el("button", { type: "button", class: "btn btn-ghost btn-sm", text: "View all", onClick: () => switchTab("attempts") })
    ),
    recentAttempts.length
      ? el(
          "div",
          { class: "table-wrap" },
          el(
            "table",
            { class: "data-table" },
            el(
              "thead",
              {},
              el("tr", {}, el("th", { text: "Student" }), el("th", { text: "Exam" }), el("th", { text: "Status" }), el("th", { text: "Total" }), el("th", { text: "Started" }))
            ),
            el(
              "tbody",
              {},
              ...recentAttempts.map((att) =>
                el(
                  "tr",
                  {},
                  el("td", { class: "font-semibold", text: sanitizeName(att.name || att.email) }),
                  el("td", { text: att.examTitle || att.examId }),
                  el(
                    "td",
                    {},
                    el("span", {
                      class: att.status === "submitted" ? "chip-static chip-success" : "chip-static chip-warning",
                      text: att.status === "submitted" ? "Submitted" : "In progress",
                    })
                  ),
                  el("td", {
                    class: "mono text-xs tnum",
                    text: att.gradedAt
                      ? `${formatMilli(att.totalScoreMilli || 0, 2)} / ${formatMilli(att.maxTotalMilli || 100000)}`
                      : "—",
                  }),
                  el("td", { class: "text-xs muted", text: formatDateTime(att.startedAt) })
                )
              )
            )
          )
        )
      : createEmptyState({
          title: "No student attempts yet",
          description: "Submitted and in-progress attempts will show up here automatically.",
        })
  );

  $("adminRoot").replaceChildren(el("div", { class: "stack-6" }, kpis, examsCard, attemptsCard));
}

/* ==================== EXAMS TAB ==================== */
function renderExams() {
  const searchInput = el("input", {
    type: "search",
    class: "input",
    placeholder: "Search exams by title...",
    value: state.examSearch,
    "aria-label": "Search exams",
    style: { maxWidth: "280px" },
  });
  const subjectSel = el(
    "select",
    { class: "select", "aria-label": "Filter by subject" },
    el("option", { value: "all", selected: state.examSubject === "all", text: "All subjects" }),
    ...SUBJECTS.map((s) => el("option", { value: s, selected: state.examSubject === s, text: s }))
  );
  const statusSel = el(
    "select",
    { class: "select", "aria-label": "Filter by status" },
    el("option", { value: "all", selected: state.examStatus === "all", text: "All statuses" }),
    el("option", { value: "published", selected: state.examStatus === "published", text: "Published" }),
    el("option", { value: "draft", selected: state.examStatus === "draft", text: "Draft" }),
    el("option", { value: "archived", selected: state.examStatus === "archived", text: "Archived" })
  );

  const tableHost = el("div");
  const drawTable = () => {
    const q = state.examSearch.trim().toLowerCase();
    const filtered = state.exams.filter((e) => {
      if (state.examSubject !== "all" && e.subject !== state.examSubject) return false;
      if (state.examStatus !== "all" && e.status !== state.examStatus) return false;
      if (q && !`${e.title || ""} ${e.description || ""} ${e.id}`.toLowerCase().includes(q)) return false;
      return true;
    });

    if (!filtered.length) {
      tableHost.replaceChildren(
        createEmptyState({
          title: "No exams match these filters",
          description: "Clear your search or filters, or create a new exam.",
        })
      );
      return;
    }

    tableHost.replaceChildren(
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
              el("th", { text: "Exam" }),
              el("th", { text: "Subject" }),
              el("th", { text: "Format" }),
              el("th", { text: "Status" }),
              el("th", { text: "Updated" }),
              el("th", { text: "Actions" })
            )
          ),
          el(
            "tbody",
            {},
            ...filtered.map((exam) => {
              const m = getExamMarks(exam);
              const isPub = exam.status === "published";
              const toggleBtn = el("button", {
                type: "button",
                class: "btn btn-secondary btn-sm",
                text: isPub ? "Unpublish" : "Publish",
                onClick: async () => {
                  const next = isPub ? "draft" : "published";
                  setButtonLoading(toggleBtn, true);
                  try {
                    await setExamStatus(exam.id, next);
                    exam.status = next;
                    toast(next === "published" ? "Exam published." : "Exam moved to draft.", "success");
                    drawTable();
                  } catch (err) {
                    toast(formatError(err), "danger");
                    setButtonLoading(toggleBtn, false);
                  }
                },
              });
              const dupBtn = el(
                "button",
                {
                  type: "button",
                  class: "btn btn-ghost btn-sm",
                  title: "Duplicate exam",
                  onClick: async () => {
                    setButtonLoading(dupBtn, true);
                    try {
                      await duplicateExam(exam.id);
                      await refreshAllData();
                      toast("Exam duplicated as a draft.", "success");
                      drawTable();
                    } catch (err) {
                      toast(formatError(err), "danger");
                      setButtonLoading(dupBtn, false);
                    }
                  },
                },
                icon("copy", 14),
                el("span", { text: "Duplicate" })
              );
              const delBtn = el(
                "button",
                {
                  type: "button",
                  class: "btn btn-danger-soft btn-sm",
                  onClick: async () => {
                    const isRepoExam = exam.questionSource === "repo";
                    const ok = await confirmModal({
                      title: "Delete this exam?",
                      message: `Delete "${exam.title}" from Firebase and also remove a matching data/exams/${exam.id}.json file from GitHub if it exists? Existing student attempts keep their saved answers and scores.`,
                      confirmLabel: "Delete exam",
                      danger: true,
                    });
                    if (!ok) return;
                    setButtonLoading(delBtn, true);
                    try {
                      // Check GitHub by exam ID, not only questionSource metadata. This also
                      // catches Firebase-backed exams that have a matching repo JSON file.
                      const repoFile = await readRepoExamFile(exam.id, state.user);
                      let suffix = "";
                      if (repoFile?.exists) {
                        if (!isGitHubReady()) {
                          throw new Error("A matching GitHub JSON file exists, but GitHub write access is not connected. Connect GitHub in the admin panel and retry. Firebase data was left untouched.");
                        }
                        const removed = await deleteRepoExamFile(exam.id, state.user);
                        if (!removed.deleted) {
                          throw new Error(`GitHub did not confirm deletion of ${removed.path}. Firebase data was left untouched.`);
                        }
                        suffix = " and removed its GitHub JSON file";
                      } else if (isRepoExam) {
                        suffix = " (its GitHub JSON file was already absent)";
                      }
                      // Only remove Firestore after the repository file is confirmed absent/deleted.
                      await deleteExamCascade(exam.id);
                      await refreshAllData();
                      toast(`Exam deleted from Firebase${suffix}.`, "success", 5000);
                      drawTable();
                    } catch (err) {
                      toast(`Delete incomplete: ${formatError(err)}`, "danger", 7500);
                      setButtonLoading(delBtn, false);
                    }
                  },
                },
                icon("trash", 14),
                el("span", { text: "Delete" })
              );
              const isRepoExam = exam.questionSource === "repo";
              return el(
                "tr",
                {},
                el(
                  "td",
                  {},
                  el(
                    "div",
                    { class: "row-wrap", style: { gap: "6px", alignItems: "center" } },
                    el("span", { class: "font-semibold", text: exam.title }),
                    el("span", {
                      class: isRepoExam ? "chip-static chip-success" : "chip-static",
                      text: isRepoExam ? "GitHub Repo" : "Firebase",
                    })
                  ),
                  isRepoExam
                    ? el("div", { class: "mono text-xs muted truncate", style: { maxWidth: "280px" }, text: exam.questionsPath || `data/exams/${exam.id}.json` })
                    : exam.description
                      ? el("div", { class: "text-xs muted truncate", style: { maxWidth: "280px" }, text: exam.description })
                      : null
                ),
                el("td", {}, el("span", { class: "chip-static chip-primary", text: exam.subject || "—" })),
                el("td", {
                  class: "mono text-xs tnum",
                  text: `${m.totalQuestions} Q · ${formatMilli(m.totalMarksMilli)} marks · ${exam.durationMinutes} min`,
                }),
                el("td", {}, statusChip(exam.status)),
                el("td", { class: "text-xs muted", text: formatDateTime(exam.updatedAt || exam.createdAt) }),
                el(
                  "td",
                  {},
                  el(
                    "div",
                    { class: "row-wrap", style: { gap: "6px" } },
                    el(
                      "button",
                      { type: "button", class: "btn btn-secondary btn-sm", onClick: () => openExamForEdit(exam.id) },
                      icon("edit", 14),
                      el("span", { text: "Edit" })
                    ),
                    toggleBtn,
                    dupBtn,
                    delBtn
                  )
                )
              );
            })
          )
        )
      )
    );
  };

  searchInput.addEventListener("input", () => {
    state.examSearch = searchInput.value;
    drawTable();
  });
  subjectSel.addEventListener("change", () => {
    state.examSubject = subjectSel.value;
    drawTable();
  });
  statusSel.addEventListener("change", () => {
    state.examStatus = statusSel.value;
    drawTable();
  });

  const refreshBtn = el(
    "button",
    {
      type: "button",
      class: "btn btn-ghost btn-sm",
      onClick: async () => {
        setButtonLoading(refreshBtn, true);
        try {
          await refreshAllData();
          drawTable();
          toast("Refreshed.", "info", 2000);
        } catch (err) {
          toast(formatError(err), "danger");
        } finally {
          setButtonLoading(refreshBtn, false);
        }
      },
    },
    icon("refresh", 14),
    el("span", { class: "btn-label", text: "Refresh" })
  );

  $("adminRoot").replaceChildren(
    el(
      "div",
      { class: "admin-toolbar" },
      el("div", { class: "row-wrap", style: { flex: "1" } }, searchInput, subjectSel, statusSel),
      refreshBtn
    ),
    tableHost
  );
  drawTable();
}

/* ==================== CREATE / EDIT EXAM TAB ==================== */
function renderEditor() {
  const ed = state.editor;
  const totalQReadout = el("input", { class: "input mono", type: "text", readonly: true, "aria-label": "Auto-counted total questions" });
  const totalMarksReadout = el("input", { class: "input mono", type: "text", readonly: true, "aria-label": "Auto-calculated total marks" });
  const validationHost = el("div", { class: "stack-3" });
  const previewHost = el("div");
  const saveBtn = el(
    "button",
    { type: "button", class: "btn btn-primary" },
    el("span", { class: "btn-label", text: ed.editingId ? "Save Changes" : "Save Exam" })
  );

  const getExpectedCount = () => {
    const n = Number(ed.expectedCount);
    return ed.expectedCount !== "" && Number.isInteger(n) && n > 0 ? n : null;
  };

  const refreshComputedAndValidation = () => {
    const count = ed.questions.length;
    const mpqMilli = Math.max(0, toMilli(ed.marksPerQuestion));
    totalQReadout.value = String(count);
    totalMarksReadout.value = formatMilli(count * mpqMilli);

    const expectedCount = getExpectedCount();
    const res = validateQuestions(ed.questions, { expectedCount, defaultSubject: ed.subject });
    const denom = expectedCount || res.totalCount;

    const nodes = [];
    if (res.valid) {
      nodes.push(
        el(
          "div",
          { class: "banner banner-success" },
          el("span", { class: "font-semibold", text: `All checks passed — ready to save.` }),
          el("span", { class: "chip-static chip-success mono tnum", text: `Valid ${res.validCount}/${denom}` })
        )
      );
    } else {
      const shown = res.errors.slice(0, 25);
      const list = el(
        "ul",
        { class: "validation-list" },
        ...shown.map((e) => el("li", { text: e })),
        res.errors.length > shown.length ? el("li", { text: `...and ${res.errors.length - shown.length} more issue(s).` }) : null
      );
      const countMismatch = expectedCount !== null && res.totalCount > 0 && res.totalCount !== expectedCount;
      nodes.push(
        el(
          "div",
          { class: "banner banner-danger", style: { alignItems: "flex-start", flexDirection: "column" } },
          el(
            "div",
            { class: "row-between", style: { width: "100%", flexWrap: "wrap", gap: "8px" } },
            el("strong", { text: `${res.errors.length} validation issue${res.errors.length === 1 ? "" : "s"} found` }),
            el(
              "div",
              { class: "row-wrap", style: { gap: "8px", alignItems: "center" } },
              countMismatch
                ? el("button", {
                    type: "button",
                    class: "btn btn-secondary btn-sm",
                    text: "Clear expected count",
                    onClick: () => {
                      ed.expectedCount = "";
                      expectedInput.value = "";
                      refreshComputedAndValidation();
                    },
                  })
                : null,
              el("span", { class: "chip-static chip-danger mono tnum", text: `Valid ${res.validCount}/${denom}` })
            )
          ),
          list
        )
      );
    }

    if (res.warnings.length) {
      nodes.push(
        el(
          "div",
          { class: "banner banner-warning", style: { alignItems: "flex-start", flexDirection: "column" } },
          el("strong", { text: `${res.warnings.length} warning${res.warnings.length === 1 ? "" : "s"} (won't block save)` }),
          el(
            "ul",
            { class: "validation-list" },
            ...res.warnings.slice(0, 15).map((w) => el("li", { text: w }))
          )
        )
      );
    }
    validationHost.replaceChildren(...nodes);

    if (ed.questions.length) {
      const validIds = new Set(res.questions.map((q) => q.id));
      previewHost.replaceChildren(
        el(
          "div",
          { class: "stack-2" },
          el("h3", { text: `Question Preview (${ed.questions.length})` }),
          el(
            "div",
            { class: "table-wrap preview-table-wrap" },
            el(
              "table",
              { class: "data-table" },
              el(
                "thead",
                {},
                el("tr", {}, el("th", { text: "#" }), el("th", { text: "ID" }), el("th", { text: "Subject" }), el("th", { text: "Question" }), el("th", { text: "Ans" }), el("th", { text: "Img" }), el("th", { text: "Check" }))
              ),
              el(
                "tbody",
                {},
                ...ed.questions.slice(0, 100).map((q, idx) => {
                  const ok = validIds.has(String(q.id || "").trim());
                  return el(
                    "tr",
                    {},
                    el("td", { class: "mono text-xs muted", text: String(idx + 1) }),
                    el("td", { class: "mono text-xs", text: String(q.id ?? "—") }),
                    el("td", { class: "text-xs", text: q.subject || ed.subject }),
                    el("td", { class: "text-xs truncate", style: { maxWidth: "360px" }, text: String(q.question || "(empty)") }),
                    el("td", { class: "mono text-xs font-semibold", text: String(q.answer || "—").toUpperCase() }),
                    el("td", { class: "text-xs muted", text: q.image ? "Yes" : "—" }),
                    el("td", {}, el("span", { class: ok ? "chip-static chip-success" : "chip-static chip-danger", text: ok ? "OK" : "Fix" }))
                  );
                })
              )
            )
          ),
          ed.questions.length > 100
            ? el("p", { class: "text-xs muted", text: `Showing first 100 of ${ed.questions.length} rows in preview.` })
            : null
        )
      );
    } else {
      previewHost.replaceChildren();
    }

    const dur = Number(ed.durationMinutes);
    const trimmedId = ed.customId.trim();
    const idOk = Boolean(ed.editingId) || !trimmedId || isValidDocId(trimmedId);
    const metaOk =
      ed.title.trim().length > 0 &&
      SUBJECTS.includes(ed.subject) &&
      idOk &&
      Number.isInteger(dur) &&
      dur >= 1 &&
      dur <= 600 &&
      mpqMilli > 0 &&
      mpqMilli <= 100000 &&
      toMilli(ed.negativeMarking) >= 0 &&
      toMilli(ed.negativeMarking) <= 100000;

    saveBtn.disabled = !(metaOk && res.valid);
    return res;
  };

  const titleInput = el("input", { class: "input", type: "text", maxlength: String(LIMITS.MAX_TITLE), placeholder: "e.g. JU-D Full Model Test 01", value: ed.title });
  const descInput = el("textarea", { class: "textarea", style: { minHeight: "76px" }, maxlength: String(LIMITS.MAX_DESC), placeholder: "Optional syllabus note or description..." }, ed.description);
  const sourceSel = el(
    "select",
    { class: "select" },
    el("option", { value: "repo", selected: ed.questionSource === "repo", text: "GitHub Repo — data/exams/*.json (Fastest, live sync)" }),
    el("option", { value: "firestore", selected: ed.questionSource === "firestore", text: "Firebase Database" })
  );
  const customIdInput = el("input", {
    class: "input mono",
    type: "text",
    maxlength: String(LIMITS.MAX_ID),
    placeholder: "Auto-generated from title (e.g. ju-d-model-01)",
    value: ed.customId,
    disabled: Boolean(ed.editingId),
    "aria-label": "Exam ID and repository filename",
  });
  const customIdHint = el("span", { class: "text-xs muted" });
  const repoInfoBanner = el("div", {
    class: "banner banner-info text-xs",
    style: { justifyContent: "space-between", flexWrap: "wrap", gap: "10px", alignItems: "center" },
  });

  const syncStorageUi = () => {
    const isRepo = ed.questionSource === "repo";
    const gh = getGitHubState();
    const previewId = ed.editingId || ed.customId.trim() || "your-exam-id";
    const saveLabel = saveBtn.querySelector(".btn-label");
    if (saveLabel) {
      if (isRepo && gh.ready) {
        saveLabel.textContent = ed.editingId ? "Save Changes & Update GitHub" : "Save & Auto-Upload to GitHub";
      } else if (isRepo) {
        saveLabel.textContent = "Save & Download Repo JSON";
      } else {
        saveLabel.textContent = ed.editingId ? "Save Changes" : "Save Exam";
      }
    }
    const trimmed = ed.customId.trim();
    if (!ed.editingId && trimmed && !isValidDocId(trimmed)) {
      customIdHint.textContent = 'Only letters, numbers, "-" and "_" are allowed.';
    } else if (isRepo) {
      customIdHint.textContent = ed.editingId
        ? `File path: data/exams/${previewId}.json (ID cannot change after creation)`
        : `Will save & load from data/exams/${previewId}.json`;
    } else {
      customIdHint.textContent = ed.editingId
        ? `Exam ID: ${previewId}`
        : "Optional custom ID; leave blank to auto-generate.";
    }
    if (repoInfoBanner) repoInfoBanner.hidden = !isRepo;
    if (!isRepo) return;

    const makeTextWrap = (iconName, message) =>
      el(
        "div",
        { class: "row", style: { gap: "8px", alignItems: "flex-start", flex: "1", minWidth: "220px" } },
        icon(iconName, 16),
        el("span", { text: message })
      );

    if (gh.probing) {
      repoInfoBanner.className = "banner banner-info text-xs";
      repoInfoBanner.replaceChildren(
        el("div", { class: "row", style: { gap: "8px", alignItems: "center" } },
          el("div", { class: "spinner", "aria-hidden": "true" }),
          el("span", { text: "Checking GitHub auto-upload status..." })
        )
      );
    } else if (gh.mode === "server" && gh.configured) {
      repoInfoBanner.className = "banner banner-success text-xs";
      repoInfoBanner.replaceChildren(
        makeTextWrap(
          "checkCircle",
          `Auto-upload active (${gh.repoFull} · ${gh.branch}). Saving uploads data/exams/${previewId}.json straight to GitHub without running GitHub Actions. Answers and explanations stay private in Firebase, and updates go live immediately.`
        )
      );
    } else if (gh.mode === "static" && gh.configured) {
      repoInfoBanner.className = "banner banner-success text-xs";
      repoInfoBanner.replaceChildren(
        makeTextWrap(
          "checkCircle",
          `GitHub connected for this session (${gh.repoFull} · ${gh.branch}). Saving uploads data/exams/${previewId}.json directly without running GitHub Actions. Answers stay private in Firebase.`
        ),
        el("button", {
          type: "button",
          class: "btn btn-ghost btn-sm",
          text: "Disconnect",
          onClick: () => {
            disconnectGitHub();
            toast("Disconnected GitHub for this session.", "info");
          },
        })
      );
    } else if (gh.mode === "static") {
      repoInfoBanner.className = "banner banner-info text-xs";
      const connectBtn = el(
        "button",
        {
          type: "button",
          class: "btn btn-secondary btn-sm",
          onClick: async () => {
            setButtonLoading(connectBtn, true);
            try {
              await connectGitHubWithFirebase(state.user);
              toast("GitHub connected. Saving will auto-upload without running Actions.", "success");
            } catch (err) {
              toast(formatError(err), "danger", 6000);
            } finally {
              setButtonLoading(connectBtn, false);
              syncStorageUi();
            }
          },
        },
        el("span", { class: "btn-label", text: "Connect GitHub" })
      );
      repoInfoBanner.replaceChildren(
        makeTextWrap(
          "info",
          `Connect GitHub to automatically upload and edit data/exams/${previewId}.json without triggering GitHub Actions (answers stay private in Firebase). Or save without connecting to download the public JSON file.`
        ),
        connectBtn
      );
    } else {
      repoInfoBanner.className = gh.mode === "server" ? "banner banner-warning text-xs" : "banner banner-info text-xs";
      const recheckBtn = el(
        "button",
        {
          type: "button",
          class: "btn btn-secondary btn-sm",
          onClick: async () => {
            setButtonLoading(recheckBtn, true);
            await probeGitHubStatus(state.user, true).catch(() => {});
            setButtonLoading(recheckBtn, false);
            syncStorageUi();
          },
        },
        el("span", { class: "btn-label", text: "Recheck" })
      );
      const msg = gh.configError
        ? gh.configError
        : gh.mode === "server"
          ? `Server auto-upload is not configured yet. Add GH_TOKEN (or REPO_SYNC_TOKEN) in Settings → Secrets (AI Studio secret names cannot start with GITHUB_). Fine-grained token scoped to ${gh.repoFull} with Contents: Read and write.`
          : `Could not verify GitHub connection. Saving downloads the public JSON file for data/exams/${previewId}.json.`;
      repoInfoBanner.replaceChildren(makeTextWrap("info", msg), recheckBtn);
    }
  };
  activeEditorSyncStorage = syncStorageUi;

  const subjectSel = el("select", { class: "select" }, ...SUBJECTS.map((s) => el("option", { value: s, selected: ed.subject === s, text: s })));
  const statusSel = el(
    "select",
    { class: "select" },
    el("option", { value: "draft", selected: ed.status === "draft", text: "Draft (hidden from students)" }),
    el("option", { value: "published", selected: ed.status === "published", text: "Published (live)" }),
    el("option", { value: "archived", selected: ed.status === "archived", text: "Archived" })
  );
  const durationInput = el("input", { class: "input mono", type: "number", min: "1", max: "600", step: "1", value: ed.durationMinutes });
  const expectedInput = el("input", { class: "input mono", type: "number", min: "1", max: String(LIMITS.MAX_QUESTIONS), step: "1", placeholder: "Optional (e.g. 80)", value: ed.expectedCount });
  const mpqInput = el("input", { class: "input mono", type: "number", min: "0.001", max: "100", step: "0.001", value: ed.marksPerQuestion });
  const negInput = el("input", { class: "input mono", type: "number", min: "0", max: "100", step: "0.001", value: ed.negativeMarking });
  const startInput = el("input", { class: "input", type: "datetime-local", value: ed.startAt });
  const endInput = el("input", { class: "input", type: "datetime-local", value: ed.endAt });
  const instrInput = el("textarea", { class: "textarea", style: { minHeight: "84px" }, placeholder: "One instruction per line (optional)..." }, ed.instructions);

  titleInput.oninput = () => {
    ed.title = titleInput.value;
    if (!ed.editingId && !ed.customIdTouched) {
      ed.customId = /[a-zA-Z0-9]/.test(ed.title) ? slugifyExamId(ed.title) : "";
      customIdInput.value = ed.customId;
      syncStorageUi();
    }
    refreshComputedAndValidation();
  };
  sourceSel.onchange = () => {
    ed.questionSource = sourceSel.value === "firestore" ? "firestore" : "repo";
    syncStorageUi();
  };
  customIdInput.oninput = () => {
    ed.customId = customIdInput.value;
    ed.customIdTouched = customIdInput.value.trim().length > 0;
    syncStorageUi();
    refreshComputedAndValidation();
  };
  descInput.oninput = () => { ed.description = descInput.value; };
  subjectSel.onchange = () => { ed.subject = subjectSel.value; refreshComputedAndValidation(); };
  statusSel.onchange = () => { ed.status = statusSel.value; };
  durationInput.oninput = () => { ed.durationMinutes = durationInput.value; refreshComputedAndValidation(); };
  expectedInput.oninput = () => { ed.expectedCount = expectedInput.value; refreshComputedAndValidation(); };
  mpqInput.oninput = () => { ed.marksPerQuestion = mpqInput.value; refreshComputedAndValidation(); };
  negInput.oninput = () => { ed.negativeMarking = negInput.value; refreshComputedAndValidation(); };
  startInput.onchange = () => { ed.startAt = startInput.value; };
  endInput.onchange = () => { ed.endAt = endInput.value; };
  instrInput.oninput = () => { ed.instructions = instrInput.value; };
  syncStorageUi();

  const applyImportedJson = (rawText) => {
    ed.pasteText = rawText;
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      toast(`Invalid JSON: ${err instanceof Error ? err.message : "check syntax."}`, "danger", 5000);
      return;
    }
    const rawList = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.questions) ? parsed.questions : null;
    const res = parseAndValidateJsonText(rawText, { expectedCount: null, defaultSubject: ed.subject });
    if (res.examMeta) {
      if (!ed.title && res.examMeta.title) ed.title = res.examMeta.title;
      if (!ed.description && res.examMeta.description) ed.description = res.examMeta.description;
      if (res.examMeta.subject) ed.subject = res.examMeta.subject;
      if (res.examMeta.durationMinutes) ed.durationMinutes = String(res.examMeta.durationMinutes);
      if (res.examMeta.marksPerQuestion !== null) ed.marksPerQuestion = String(res.examMeta.marksPerQuestion);
      if (res.examMeta.negativeMarking !== null) ed.negativeMarking = String(res.examMeta.negativeMarking);
      if (res.examMeta.totalQuestions && res.examMeta.totalQuestions > 0) {
        ed.expectedCount = rawList && res.examMeta.totalQuestions === rawList.length
          ? ""
          : String(res.examMeta.totalQuestions);
      }
      if (res.examMeta.shuffleQuestions !== null) ed.shuffleQuestions = res.examMeta.shuffleQuestions;
      if (res.examMeta.shuffleOptions !== null) ed.shuffleOptions = res.examMeta.shuffleOptions;
      if (res.examMeta.instructions?.length && !ed.instructions) ed.instructions = res.examMeta.instructions.join("\n");
    }
    if (!ed.editingId && !ed.customIdTouched) {
      const importedId = typeof parsed?.exam?.id === "string" ? parsed.exam.id.trim() : "";
      if (importedId && isValidDocId(importedId)) {
        ed.customId = importedId;
      } else if (ed.title && /[a-zA-Z0-9]/.test(ed.title)) {
        ed.customId = slugifyExamId(ed.title);
      }
    }
    if (rawList) {
      ed.questions = rawList.map((item, idx) => ({
        id: item?.id !== undefined && item?.id !== null ? String(item.id).trim() : `q${idx + 1}`,
        question: typeof item?.question === "string" ? item.question : "",
        options: {
          A: typeof item?.options?.A === "string" ? item.options.A : "",
          B: typeof item?.options?.B === "string" ? item.options.B : "",
          C: typeof item?.options?.C === "string" ? item.options.C : "",
          D: typeof item?.options?.D === "string" ? item.options.D : "",
        },
        answer: typeof item?.answer === "string" ? item.answer.trim().toUpperCase() : "A",
        explanation: typeof item?.explanation === "string" ? item.explanation : "",
        image: sanitizeHttpUrl(Array.isArray(item?.image) ? item.image[0] : item?.image) || "",
        images: (Array.isArray(item?.image) ? item.image : Array.isArray(item?.images) ? item.images : []).map(sanitizeHttpUrl).filter(Boolean),
        optionImages: Object.fromEntries(["A", "B", "C", "D"].map((key) => [key, (Array.isArray(item?.optionImages?.[key]) ? item.optionImages[key] : item?.optionImages?.[key] ? [item.optionImages[key]] : []).map(sanitizeHttpUrl).filter(Boolean)])),
        subject: typeof item?.subject === "string" && item.subject.trim() ? item.subject.trim() : ed.subject,
      }));
      ed.manualPage = 1;
      const postCheck = validateQuestions(ed.questions, { expectedCount: getExpectedCount(), defaultSubject: ed.subject });
      toast(
        postCheck.valid
          ? `Loaded ${postCheck.validCount} valid question${postCheck.validCount === 1 ? "" : "s"}.`
          : `Loaded ${rawList.length} row${rawList.length === 1 ? "" : "s"} with ${postCheck.errors.length} issue${postCheck.errors.length === 1 ? "" : "s"} to fix.`,
        postCheck.valid ? "success" : "warning"
      );
      renderEditor();
    } else {
      toast(res.errors[0] || "Could not find a questions array in JSON.", "danger");
    }
  };

  const modeHost = el("div", { class: "stack-4" });
  const renderInputMode = () => {
    if (ed.inputMode === "upload") {
      const fileInput = el("input", { type: "file", accept: ".json,application/json", class: "sr-only" });
      const handleFile = async (file) => {
        if (!file) return;
        if (file.size > 5 * 1024 * 1024) {
          toast("JSON file is too large (max 5 MB).", "danger");
          return;
        }
        const text = await file.text();
        applyImportedJson(text);
      };
      fileInput.onchange = () => handleFile(fileInput.files?.[0]);

      const zone = el(
        "label",
        { class: "dropzone", tabindex: "0" },
        icon("upload", 32),
        el("strong", { text: "Drop questions.json here or click to browse" }),
        el("span", { class: "text-xs muted", text: "Supports Bangla + English UTF-8, up to 500 questions (array or { exam, questions })." }),
        fileInput
      );
      zone.addEventListener("dragover", (e) => { e.preventDefault(); zone.classList.add("is-dragover"); });
      zone.addEventListener("dragleave", () => zone.classList.remove("is-dragover"));
      zone.addEventListener("drop", (e) => {
        e.preventDefault();
        zone.classList.remove("is-dragover");
        handleFile(e.dataTransfer?.files?.[0]);
      });
      zone.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInput.click(); }
      });
      modeHost.replaceChildren(zone);
    } else if (ed.inputMode === "paste") {
      const ta = el("textarea", {
        class: "textarea mono text-xs",
        style: { minHeight: "240px" },
        placeholder: '{"exam": { ... }, "questions": [ ... ]}',
      }, ed.pasteText);
      ta.oninput = () => { ed.pasteText = ta.value; };
      modeHost.replaceChildren(
        ta,
        el(
          "div",
          { class: "row-wrap" },
          el("button", {
            type: "button",
            class: "btn btn-primary btn-sm",
            text: "Validate & Load JSON",
            onClick: () => applyImportedJson(ta.value),
          }),
          el("button", {
            type: "button",
            class: "btn btn-secondary btn-sm",
            text: "Sync from current questions",
            onClick: () => {
              ed.pasteText = JSON.stringify({
                exam: {
                  title: ed.title,
                  description: ed.description,
                  subject: ed.subject,
                  durationMinutes: Number(ed.durationMinutes) || 50,
                  totalQuestions: ed.questions.length,
                  marksPerQuestion: Number(ed.marksPerQuestion) || 1.125,
                  negativeMarking: Number(ed.negativeMarking === "" ? "0.20" : ed.negativeMarking),
                },
                questions: ed.questions,
              }, null, 2);
              ta.value = ed.pasteText;
            },
          })
        )
      );
    } else {
      const addQuestion = () => {
        ed.questions.push({
          id: nextUniqueQuestionId(ed.questions),
          question: "",
          options: { A: "", B: "", C: "", D: "" },
          answer: "A",
          explanation: "",
          image: "",
          subject: ed.subject,
        });
        ed.manualPage = Math.max(1, Math.ceil(ed.questions.length / ed.manualPageSize));
        renderInputMode();
        refreshComputedAndValidation();
      };

      const totalPages = Math.max(1, Math.ceil(ed.questions.length / ed.manualPageSize));
      if (ed.manualPage > totalPages) ed.manualPage = totalPages;
      const startIdx = (ed.manualPage - 1) * ed.manualPageSize;
      const pageItems = ed.questions.slice(startIdx, startIdx + ed.manualPageSize);

      const list = el(
        "div",
        { class: "manual-q-list" },
        ...pageItems.map((q, localIdx) => {
          const idx = startIdx + localIdx;
          const radioName = `correct-opt-${idx}-${Math.random().toString(36).slice(2, 6)}`;
          const idIn = el("input", { class: "input mono text-xs", style: { width: "110px", minHeight: "34px", padding: "6px 10px" }, value: q.id, placeholder: "ID" });
          const subjIn = el(
            "select",
            { class: "select text-xs", style: { width: "130px", minHeight: "34px", padding: "6px 10px" } },
            ...SUBJECTS.map((s) => el("option", { value: s, selected: (q.subject || ed.subject) === s, text: s }))
          );
          const qIn = el("textarea", { class: "textarea", style: { minHeight: "72px" }, placeholder: "Question text (Bangla or English)..." }, q.question);
          const imgIn = el("input", { class: "input text-xs", type: "url", placeholder: "Optional image URL (https://...)", value: q.image || "" });
          const expIn = el("textarea", { class: "textarea", style: { minHeight: "58px" }, placeholder: "Optional explanation shown after submission..." }, q.explanation || "");

          idIn.oninput = () => { q.id = idIn.value; refreshComputedAndValidation(); };
          subjIn.onchange = () => { q.subject = subjIn.value; };
          qIn.oninput = () => { q.question = qIn.value; refreshComputedAndValidation(); };
          imgIn.oninput = () => { q.image = imgIn.value; refreshComputedAndValidation(); };
          expIn.oninput = () => { q.explanation = expIn.value; };

          const optGrid = el(
            "div",
            { class: "manual-options-grid" },
            ...OPTION_KEYS.map((key) => {
              const radio = el("input", {
                type: "radio",
                name: radioName,
                value: key,
                checked: q.answer === key,
                title: `Mark ${key} as correct answer`,
                "aria-label": `Mark option ${key} as correct`,
              });
              radio.onchange = () => { q.answer = key; refreshComputedAndValidation(); };
              const optInput = el("input", {
                class: "input",
                type: "text",
                placeholder: `Option ${key}`,
                value: q.options[key] || "",
              });
              optInput.oninput = () => { q.options[key] = optInput.value; refreshComputedAndValidation(); };
              return el(
                "div",
                { class: "manual-option-cell" },
                radio,
                el("span", { class: "mono text-xs font-semibold", text: key }),
                optInput
              );
            })
          );

          return el(
            "div",
            { class: "manual-q-item" },
            el(
              "div",
              { class: "manual-q-head" },
              el("div", { class: "row-wrap", style: { gap: "8px" } }, el("strong", { class: "mono text-sm", text: `Q${idx + 1}` }), idIn, subjIn),
              el(
                "div",
                { class: "row", style: { gap: "4px" } },
                el("button", {
                  type: "button",
                  class: "btn btn-ghost btn-icon-sm",
                  disabled: idx === 0,
                  "aria-label": "Move question up",
                  onClick: () => {
                    [ed.questions[idx - 1], ed.questions[idx]] = [ed.questions[idx], ed.questions[idx - 1]];
                    renderInputMode();
                  },
                }, icon("arrowUp", 15)),
                el("button", {
                  type: "button",
                  class: "btn btn-ghost btn-icon-sm",
                  disabled: idx === ed.questions.length - 1,
                  "aria-label": "Move question down",
                  onClick: () => {
                    [ed.questions[idx + 1], ed.questions[idx]] = [ed.questions[idx], ed.questions[idx + 1]];
                    renderInputMode();
                  },
                }, icon("arrowDown", 15)),
                el("button", {
                  type: "button",
                  class: "btn btn-danger-soft btn-icon-sm",
                  "aria-label": "Delete question",
                  onClick: () => {
                    ed.questions.splice(idx, 1);
                    renderInputMode();
                    refreshComputedAndValidation();
                  },
                }, icon("trash", 15))
              )
            ),
            qIn,
            optGrid,
            el("div", { class: "form-grid" }, imgIn, expIn)
          );
        })
      );

      const pager = totalPages > 1
        ? el(
            "div",
            { class: "pagination" },
            el("span", { text: `Showing ${startIdx + 1}–${Math.min(startIdx + ed.manualPageSize, ed.questions.length)} of ${ed.questions.length}` }),
            el(
              "div",
              { class: "row", style: { gap: "8px" } },
              el("button", { type: "button", class: "btn btn-secondary btn-sm", disabled: ed.manualPage <= 1, text: "Prev", onClick: () => { ed.manualPage -= 1; renderInputMode(); } }),
              el("span", { class: "mono text-xs", text: `${ed.manualPage}/${totalPages}` }),
              el("button", { type: "button", class: "btn btn-secondary btn-sm", disabled: ed.manualPage >= totalPages, text: "Next", onClick: () => { ed.manualPage += 1; renderInputMode(); } })
            )
          )
        : null;

      modeHost.replaceChildren(
        el(
          "div",
          { class: "row-between" },
          el("span", { class: "text-xs muted", text: "Select the green radio button beside the correct option (A–D)." }),
          el("button", { type: "button", class: "btn btn-secondary btn-sm", onClick: addQuestion }, icon("plus", 14), el("span", { text: "Add question" }))
        ),
        ed.questions.length ? list : el("div", { class: "banner banner-info", text: 'No questions yet. Click "Add question" or import JSON using the other tabs.' }),
        pager,
        ed.questions.length
          ? el("div", { class: "row", style: { justifyContent: "flex-end" } }, el("button", { type: "button", class: "btn btn-secondary btn-sm", onClick: addQuestion }, icon("plus", 14), el("span", { text: "Add another question" })))
          : null
      );
    }
  };

  const modeChips = el(
    "div",
    { class: "chip-group", role: "group", "aria-label": "Question input mode" },
    ...[
      { key: "paste", label: "Paste JSON" },
      { key: "upload", label: "Upload JSON" },
      { key: "manual", label: `Manual Editor (${ed.questions.length})` },
    ].map((m) =>
      el("button", {
        type: "button",
        class: "chip",
        "aria-pressed": String(ed.inputMode === m.key),
        text: m.label,
        onClick: () => {
          ed.inputMode = m.key;
          if (m.key === "paste" && ed.questions.length && !ed.pasteText) {
            ed.pasteText = JSON.stringify({ questions: ed.questions }, null, 2);
          }
          modeChips.querySelectorAll(".chip").forEach((c, idx) => {
            c.setAttribute("aria-pressed", String(["paste", "upload", "manual"][idx] === m.key));
          });
          renderInputMode();
        },
      })
    )
  );

  saveBtn.onclick = async () => {
    const res = refreshComputedAndValidation();
    if (!res.valid) {
      toast("Fix validation issues before saving.", "danger");
      return;
    }
    const startMs = ed.startAt ? Date.parse(ed.startAt) : 0;
    const endMs = ed.endAt ? Date.parse(ed.endAt) : 0;
    if (startMs && endMs && endMs <= startMs) {
      toast("End window must be after start window.", "danger");
      return;
    }
    const rawCustomId = ed.customId.trim();
    if (!ed.editingId && rawCustomId && !isValidDocId(rawCustomId)) {
      toast('Exam ID must use only letters, numbers, "-" and "_".', "danger");
      return;
    }
    const isRepo = ed.questionSource === "repo";
    const wasEditing = Boolean(ed.editingId);
    const wasRepo = ed.originalQuestionSource === "repo";
    const resolvedId = ed.editingId || rawCustomId || (isRepo ? slugifyExamId(ed.title) : "");
    const meta = {
      title: ed.title,
      description: ed.description,
      subject: ed.subject,
      questionSource: ed.questionSource,
      customId: !ed.editingId ? resolvedId : "",
      durationMinutes: Math.floor(Number(ed.durationMinutes)),
      marksPerQuestionMilli: toMilli(ed.marksPerQuestion),
      negativeMarkingMilli: toMilli(ed.negativeMarking),
      shuffleQuestions: false,
      shuffleOptions: false,
      status: ed.status,
      instructions: ed.instructions.split("\n").map((s) => s.trim()).filter(Boolean),
      startAtMs: startMs || null,
      endAtMs: endMs || null,
    };

    setButtonLoading(saveBtn, true);
    let uploadedPath = "";
    try {
      if (isRepo && getGitHubState().mode === "unknown") {
        await probeGitHubStatus(state.user).catch(() => {});
      }
      const autoUpload = isRepo && isGitHubReady();
      if (autoUpload) {
        if (!wasEditing) {
          const existingExam = await getExam(resolvedId, false);
          if (existingExam) {
            toast(`An exam with ID "${resolvedId}" already exists. Choose a different Exam ID.`, "danger", 5500);
            setButtonLoading(saveBtn, false);
            return;
          }
        }
        const questionsWithLocalImages = await localizeQuestionImages(resolvedId, res.questions);
        res.questions = questionsWithLocalImages;
        const publicPayload = buildPublicRepoPayload(resolvedId, meta, questionsWithLocalImages);
        const uploaded = await uploadRepoExamFile(resolvedId, publicPayload, { isUpdate: wasEditing }, state.user);
        uploadedPath = uploaded.path;
        meta.questionsCommit = sanitizeCommitSha(uploaded.commitSha);
      }

      const savedId = await saveExamWithQuestions(meta, res.questions, ed.editingId);
      const savedQuestions = res.questions;

      let cleanupNote = "";
      let cleanupWarn = false;
      if (wasEditing && wasRepo && !isRepo && isGitHubReady()) {
        try {
          const removed = await deleteRepoExamFile(ed.editingId, state.user);
          if (removed.deleted) cleanupNote = " Removed old GitHub JSON file.";
        } catch (ghErr) {
          cleanupWarn = true;
          cleanupNote = ` Could not remove old data/exams/${ed.editingId}.json from GitHub: ${formatError(ghErr)}`;
        }
      }

      if (autoUpload) {
        toast(
          `${wasEditing ? "Updated" : "Saved"} exam and uploaded ${uploadedPath} to GitHub (no Action triggered — live now).`,
          "success",
          5500
        );
      } else if (isRepo) {
        toast(
          "Saved metadata & answer key to Firebase. Upload the downloaded JSON to data/exams/ on GitHub.",
          "success",
          5500
        );
      } else {
        toast(
          `${wasEditing ? "Exam updated." : "Exam created."}${cleanupNote}`,
          cleanupWarn ? "warning" : "success",
          cleanupWarn ? 6500 : 4000
        );
      }

      state.editor = createBlankEditor();
      await refreshAllData();
      switchTab("exams");

      if (isRepo && !autoUpload) {
        const publicPayload = buildPublicRepoPayload(savedId, meta, savedQuestions);
        const jsonText = JSON.stringify(publicPayload, null, 2);
        const fileName = `${savedId}.json`;
        const repoPath = `data/exams/${fileName}`;
        const gh = getGitHubState();
        downloadFile(fileName, jsonText, "application/json");

        const content = el(
          "div",
          { class: "stack-3" },
          el("p", {
            class: "text-sm muted",
            text: "No question documents were uploaded to Firebase — only the exam info (1 doc) and private answer key (1 doc) were saved. Answers and explanations have been stripped from the downloaded file.",
          }),
          el(
            "div",
            { class: "banner banner-info", style: { flexDirection: "column", alignItems: "stretch", gap: "6px" } },
            el("span", { class: "text-xs font-semibold", text: "Upload the downloaded file to this exact repo path:" }),
            el("code", { class: "mono text-xs", text: repoPath })
          ),
          el(
            "ol",
            { class: "validation-list text-sm" },
            el("li", { text: `Open ${gh.repoFull} on GitHub → navigate to the data/exams/ folder.` }),
            el("li", { text: `Upload ${fileName} and commit to ${gh.branch}. GitHub Actions will be skipped automatically and the site reads the file directly from GitHub.` }),
            el("li", {
              text: gh.mode === "static"
                ? 'Tip: click "Connect GitHub" in the editor next time to auto-upload directly without downloading.'
                : "Tip: add GH_TOKEN in Settings → Secrets to enable one-click auto-upload next time.",
            })
          )
        );
        const modal = openModal({
          title: wasEditing ? "Update JSON file on GitHub" : "Upload JSON file to GitHub",
          content,
          actions: [
            el("button", {
              type: "button",
              class: "btn btn-secondary",
              text: "Download JSON again",
              onClick: () => downloadFile(fileName, jsonText, "application/json"),
            }),
            el("button", {
              type: "button",
              class: "btn btn-primary",
              text: "Done",
              onClick: () => modal.close(),
            }),
          ],
        });
      }
    } catch (err) {
      const msg = uploadedPath
        ? `Uploaded ${uploadedPath} to GitHub, but saving to Firebase failed: ${formatError(err)} Click Save again to finish.`
        : formatError(err);
      toast(msg, "danger", 7000);
      setButtonLoading(saveBtn, false);
    }
  };

  const card = el(
    "div",
    { class: "card stack-4" },
    el(
      "div",
      { class: "row-between", style: { flexWrap: "wrap" } },
      el("h2", { text: ed.editingId ? "Edit Exam" : "Create New Exam" }),
      el(
        "div",
        { class: "row-wrap", style: { gap: "8px" } },
        el("button", {
          type: "button",
          class: "btn btn-secondary btn-sm",
          text: "Apply 80 Q / 90 marks preset",
          onClick: () => {
            ed.durationMinutes = "50";
            ed.expectedCount = "80";
            ed.marksPerQuestion = "1.125";
            ed.negativeMarking = "0.20";
            durationInput.value = "50";
            expectedInput.value = "80";
            mpqInput.value = "1.125";
            negInput.value = "0.20";
            refreshComputedAndValidation();
            toast("Applied JU-D preset: 80 Q × 1.125 = 90 marks, 50 min, -0.20.", "info");
          },
        }),
        el("button", {
          type: "button",
          class: "btn btn-ghost btn-sm",
          text: "Reset form",
          onClick: () => {
            state.editor = createBlankEditor();
            renderEditor();
          },
        })
      )
    ),
    el("hr", { class: "section-divider" }),
    el(
      "div",
      { class: "row-between", style: { flexWrap: "wrap" } },
      el("h3", { text: "Questions Bank" }),
      el(
        "div",
        { class: "row-wrap", style: { gap: "8px" } },
        el("button", {
          type: "button",
          class: "btn btn-ghost btn-sm",
          onClick: () => downloadFile("questions.template.json", JSON.stringify(buildTemplateJson(2), null, 2), "application/json"),
        }, icon("download", 14), el("span", { text: "Download JSON template" })),
        el("button", {
          type: "button",
          class: "btn btn-ghost btn-sm",
          onClick: () => downloadFile("questions-80.template.json", JSON.stringify(buildTemplateJson(80), null, 2), "application/json"),
        }, icon("download", 14), el("span", { text: "80-Q template" })),
        el("button", {
          type: "button",
          class: "btn btn-secondary btn-sm",
          text: "Load sample (5 Q)",
          onClick: async () => {
            try {
              const resp = await fetch("./data/questions.sample.json");
              if (!resp.ok) throw new Error("Sample file not found.");
              applyImportedJson(await resp.text());
            } catch (err) {
              toast(formatError(err), "danger");
            }
          },
        }),
        el("button", {
          type: "button",
          class: "btn btn-secondary btn-sm",
          onClick: () => openGitHubFilePickerModal(),
        }, icon("download", 14), el("span", { text: "Load from GitHub" })),
        el("button", {
          type: "button",
          class: "btn btn-ghost btn-sm",
          disabled: !ed.questions.length,
          text: "Download public JSON",
          onClick: () => {
            const targetId = ed.editingId || ed.customId.trim() || slugifyExamId(ed.title);
            const payload = buildPublicRepoPayload(
              targetId,
              {
                title: ed.title,
                description: ed.description,
                subject: ed.subject,
                durationMinutes: Number(ed.durationMinutes) || 50,
                marksPerQuestionMilli: toMilli(ed.marksPerQuestion || "1.125"),
                negativeMarkingMilli: toMilli(ed.negativeMarking === "" ? "0.20" : ed.negativeMarking),
                shuffleQuestions: false,
                shuffleOptions: false,
                instructions: ed.instructions.split("\n").map((s) => s.trim()).filter(Boolean),
              },
              ed.questions
            );
            downloadFile(`${targetId}.json`, JSON.stringify(payload, null, 2), "application/json");
          },
        }),
        el("button", {
          type: "button",
          class: "btn btn-ghost btn-sm",
          disabled: !ed.questions.length,
          text: "Export full JSON",
          onClick: () => downloadFile(`${slugifyExamId(ed.title || "exam")}-full.json`, JSON.stringify({ exam: { id: ed.editingId || ed.customId.trim() || undefined, title: ed.title, subject: ed.subject, durationMinutes: Number(ed.durationMinutes) || 50, totalQuestions: ed.questions.length, marksPerQuestion: Number(ed.marksPerQuestion) || 1.125, negativeMarking: Number(ed.negativeMarking === "" ? "0.20" : ed.negativeMarking) }, questions: ed.questions }, null, 2), "application/json"),
        })
      )
    ),
    modeChips,
    modeHost,
    validationHost,
    previewHost,
    el(
      "div",
      { class: "form-grid" },
      el("div", { class: "field form-span-2" }, el("label", { class: "field-label", text: "Exam title *" }), titleInput),
      el("div", { class: "field form-span-2" }, el("label", { class: "field-label", text: "Description" }), descInput),
      el("div", { class: "field" }, el("label", { class: "field-label", text: "Question storage" }), sourceSel),
      el("div", { class: "field" }, el("label", { class: "field-label", text: "Exam ID / filename" }), customIdInput, customIdHint)
    ),
    repoInfoBanner,
    el(
      "div",
      { class: "form-grid-3" },
      el("div", { class: "field" }, el("label", { class: "field-label", text: "Subject *" }), subjectSel),
      el("div", { class: "field" }, el("label", { class: "field-label", text: "Duration (min) *" }), durationInput),
      el("div", { class: "field" }, el("label", { class: "field-label", text: "Status" }), statusSel),
      el("div", { class: "field" }, el("label", { class: "field-label", text: "Total questions (auto)" }), totalQReadout),
      el("div", { class: "field" }, el("label", { class: "field-label", text: "Expected count (optional)" }), expectedInput),
      el("div", { class: "field" }, el("label", { class: "field-label", text: "Total marks (auto)" }), totalMarksReadout),
      el("div", { class: "field" }, el("label", { class: "field-label", text: "Marks per question *" }), mpqInput),
      el("div", { class: "field" }, el("label", { class: "field-label", text: "Negative marking" }), negInput),
      el("div", { class: "field" }, el("label", { class: "field-label", text: "Start window (optional)" }), startInput)
    ),
    el(
      "div",
      { class: "form-grid" },
      el("div", { class: "field" }, el("label", { class: "field-label", text: "End window (optional)" }), endInput),
      el("div", { class: "field form-span-2" }, el("label", { class: "field-label", text: "Instructions (one per line)" }), instrInput)
    ),
    el("div", { class: "row", style: { justifyContent: "flex-end", marginTop: "8px" } }, saveBtn)
  );

  $("adminRoot").replaceChildren(card);
  renderInputMode();
  refreshComputedAndValidation();
}

/* ==================== ATTEMPTS TAB ==================== */
function renderAttempts() {
  const searchInput = el("input", {
    type: "search",
    class: "input",
    placeholder: "Search student name, email, or exam...",
    value: state.attemptSearch,
    style: { maxWidth: "280px" },
  });
  const examSel = el(
    "select",
    { class: "select", "aria-label": "Filter by exam" },
    el("option", { value: "all", selected: state.attemptExam === "all", text: "All exams" }),
    ...state.exams.map((e) => el("option", { value: e.id, selected: state.attemptExam === e.id, text: e.title }))
  );
  const sortSel = el(
    "select",
    { class: "select", "aria-label": "Sort attempts" },
    el("option", { value: "newest", selected: state.attemptSort === "newest", text: "Newest first" }),
    el("option", { value: "score_desc", selected: state.attemptSort === "score_desc", text: "Score: high to low" }),
    el("option", { value: "score_asc", selected: state.attemptSort === "score_asc", text: "Score: low to high" }),
    el("option", { value: "flags", selected: state.attemptSort === "flags", text: "Most flagged" })
  );

  const getFiltered = () => {
    const q = state.attemptSearch.trim().toLowerCase();
    const list = state.attempts.filter((a) => {
      if (state.attemptExam !== "all" && a.examId !== state.attemptExam) return false;
      if (q && !`${a.name || ""} ${a.email || ""} ${a.examTitle || ""} ${a.examId}`.toLowerCase().includes(q)) return false;
      return true;
    });
    list.sort((a, b) => {
      if (state.attemptSort === "score_desc") return Number(b.totalScoreMilli || -1) - Number(a.totalScoreMilli || -1);
      if (state.attemptSort === "score_asc") return Number(a.totalScoreMilli ?? 1e12) - Number(b.totalScoreMilli ?? 1e12);
      if (state.attemptSort === "flags") return countFlags(b) - countFlags(a);
      return toMillis(b.submittedAt || b.startedAt) - toMillis(a.submittedAt || a.startedAt);
    });
    return list;
  };

  const host = el("div");
  const draw = () => {
    const filtered = getFiltered();
    if (!filtered.length) {
      host.replaceChildren(
        createEmptyState({
          title: "No attempts found",
          description: "Try clearing the search query or selecting a different exam.",
        })
      );
      return;
    }

    const totalPages = Math.max(1, Math.ceil(filtered.length / state.attemptPageSize));
    if (state.attemptPage > totalPages) state.attemptPage = totalPages;
    const start = (state.attemptPage - 1) * state.attemptPageSize;
    const slice = filtered.slice(start, start + state.attemptPageSize);

    const tbody = el(
      "tbody",
      {},
      ...slice.map((att) => {
        const flags = [];
        if (att.status === "submitted") {
          flags.push(
            el("span", {
              class: att.scoreMismatch ? "chip-static chip-danger" : att.verified ? "chip-static chip-success" : "chip-static",
              text: att.scoreMismatch ? "Mismatch" : att.verified ? "Verified" : "Provisional",
            })
          );
        }
        if (att.lateSubmit) flags.push(el("span", { class: "chip-static chip-warning", text: "Late" }));
        if (att.autoSubmitted) flags.push(el("span", { class: "chip-static chip-warning", text: "Auto" }));
        const tabs = Number(att.tabSwitchCount || 0);
        if (tabs > 0) {
          flags.push(el("span", { class: tabs > 3 ? "chip-static chip-danger" : "chip-static chip-warning", text: `Tabs: ${tabs}` }));
        }

        const scoreCell = att.gradedAt
          ? `${formatMilli(att.examMarksMilli || 0, 2)} + ${formatMilli(att.gpaMarksMilli || 0, 2)} = ${formatMilli(att.totalScoreMilli || 0, 2)} / ${formatMilli(att.maxTotalMilli || 100000)}`
          : "—";

        const resetBtn = el(
          "button",
          {
            type: "button",
            class: "btn btn-danger-soft btn-sm",
            text: "Reset",
            onClick: async () => {
              const ok = await confirmModal({
                title: "Reset student attempt?",
                message: `Delete ${sanitizeName(att.name)}'s attempt and leaderboard entry for "${att.examTitle || att.examId}"? They will be able to take the exam again.`,
                confirmLabel: "Reset attempt",
                danger: true,
              });
              if (!ok) return;
              setButtonLoading(resetBtn, true);
              try {
                await resetStudentAttempt(att.examId, att.uid);
                state.attempts = state.attempts.filter((x) => x.id !== att.id);
                toast("Attempt reset.", "success");
                draw();
              } catch (err) {
                toast(formatError(err), "danger");
                setButtonLoading(resetBtn, false);
              }
            },
          }
        );

        return el(
          "tr",
          {},
          el(
            "td",
            {},
            el("div", { class: "font-semibold", text: sanitizeName(att.name || att.email) }),
            el("div", { class: "text-xs muted", text: att.email || att.uid })
          ),
          el(
            "td",
            {},
            el("div", { text: att.examTitle || att.examId }),
            el("div", { class: "text-xs muted", text: formatDateTime(att.submittedAt || att.startedAt) })
          ),
          el(
            "td",
            {},
            el("span", {
              class: att.status === "submitted" ? "chip-static chip-success" : "chip-static chip-warning",
              text: att.status === "submitted" ? "Submitted" : "In progress",
            })
          ),
          el("td", { class: "mono text-xs tnum", text: scoreCell }),
          el("td", { class: "mono text-xs tnum", text: att.status === "submitted" ? formatDuration(att.timeTakenSeconds || 0) : "—" }),
          el("td", {}, el("div", { class: "flag-row" }, ...flags)),
          el(
            "td",
            {},
            el(
              "div",
              { class: "row-wrap", style: { gap: "6px" } },
              el("a", {
                href: `./result.html?exam=${encodeURIComponent(att.examId)}&uid=${encodeURIComponent(att.uid)}`,
                class: "btn btn-secondary btn-sm",
                text: "Review",
              }),
              el("button", {
                type: "button",
                class: "btn btn-ghost btn-sm",
                text: "JSON",
                onClick: async () => {
                  try {
                    const full = att._compact ? (await getAttempt(att.examId, att.uid)) || att : att;
                    downloadFile(`attempt-${att.examId}-${att.uid.slice(0, 8)}.json`, JSON.stringify(full, null, 2), "application/json");
                  } catch (err) {
                    toast(formatError(err), "danger");
                  }
                },
              }),
              resetBtn
            )
          )
        );
      })
    );

    host.replaceChildren(
      el(
        "div",
        { class: "table-wrap" },
        el(
          "table",
          { class: "data-table" },
          el(
            "thead",
            {},
            el("tr", {}, el("th", { text: "Student" }), el("th", { text: "Exam" }), el("th", { text: "Status" }), el("th", { text: "Exam + GPA = Total" }), el("th", { text: "Time" }), el("th", { text: "Flags" }), el("th", { text: "Actions" }))
          ),
          tbody
        )
      ),
      el(
        "div",
        { class: "pagination" },
        el("span", { text: `Showing ${start + 1}–${Math.min(start + state.attemptPageSize, filtered.length)} of ${filtered.length}` }),
        el(
          "div",
          { class: "row", style: { gap: "8px" } },
          el("button", { type: "button", class: "btn btn-secondary btn-sm", disabled: state.attemptPage <= 1, text: "Prev", onClick: () => { state.attemptPage -= 1; draw(); } }),
          el("span", { class: "mono text-xs", text: `${state.attemptPage}/${totalPages}` }),
          el("button", { type: "button", class: "btn btn-secondary btn-sm", disabled: state.attemptPage >= totalPages, text: "Next", onClick: () => { state.attemptPage += 1; draw(); } })
        )
      )
    );
  };

  const verifyAllBtn = el(
    "button",
    {
      type: "button",
      class: "btn btn-secondary btn-sm",
      onClick: async () => {
        if (state.attempts.some((a) => a._compact)) {
          await refreshAllData().catch(() => {});
        }
        const targets = getFiltered().filter((a) => a.status === "submitted");
        if (!targets.length) {
          toast("No submitted attempts in the current filter.", "info");
          return;
        }
        const ok = await confirmModal({
          title: `Recalculate & verify ${targets.length} attempt${targets.length === 1 ? "" : "s"}?`,
          message: "Each submitted attempt will be re-graded against its immutable answers and the official answer keys. Any mismatches will be flagged and corrected.",
          confirmLabel: "Start verification",
        });
        if (!ok) return;

        setButtonLoading(verifyAllBtn, true);
        try {
          const examCache = new Map();
          const photoMap = new Map(state.users.map((u) => [u.id, u.photoURL || null]));
          let verifiedCount = 0;
          let mismatchCount = 0;

          for (const att of targets) {
            if (!examCache.has(att.examId)) {
              const [exam, keys] = await Promise.all([
                getExam(att.examId, false).catch(() => null),
                getExamKeys(att.examId).catch(() => new Map()),
              ]);
              const questions = await getExamQuestions(att.examId, exam, false).catch(() => []);
              examCache.set(att.examId, { exam, questions, keys });
            }
            const { exam, questions, keys } = examCache.get(att.examId);
            const fresh = gradeAttempt({ attempt: att, questions, keys, exam });
            const mismatch = hasScoreMismatch(att, fresh);
            if (mismatch) mismatchCount += 1;
            const gradePayload = { ...fresh, verified: true, scoreMismatch: mismatch };
            const lbPayload = buildLeaderboardPayload(att, gradePayload, photoMap.get(att.uid) || null);
            await adminSaveVerifiedGrade(att.examId, att.uid, gradePayload, lbPayload, att.id);
            Object.assign(att, gradePayload, { gradedAt: new Date() });
            verifiedCount += 1;
          }

          toast(
            `Verified ${verifiedCount} attempt${verifiedCount === 1 ? "" : "s"} (${mismatchCount} mismatch${mismatchCount === 1 ? "" : "es"} flagged).`,
            mismatchCount ? "warning" : "success",
            6000
          );
          draw();
        } catch (err) {
          toast(formatError(err), "danger", 6000);
        } finally {
          setButtonLoading(verifyAllBtn, false);
        }
      },
    },
    icon("refresh", 14),
    el("span", { class: "btn-label", text: "Recalculate & verify" })
  );

  const exportCsvBtn = el(
    "button",
    {
      type: "button",
      class: "btn btn-secondary btn-sm",
      onClick: () => {
        const rows = getFiltered();
        const headers = [
          "Student Name", "Email", "Exam", "Subject", "Status",
          "Exam Marks", "Exam Max", "SSC GPA", "HSC GPA", "GPA Marks",
          "Total Score", "Max Total", "Correct", "Wrong", "Skipped",
          "Accuracy %", "Time Taken (s)", "Tab Switches", "Auto Submitted",
          "Late Submit", "Verified", "Score Mismatch", "Started At", "Submitted At",
        ];
        const lines = [headers.map(csvCell).join(",")];
        for (const a of rows) {
          const maxTotal = Number(a.maxTotalMilli || Number(a.totalMarksMilli || 90000) + LIMITS.MAX_GPA_MILLI);
          const examMax = Math.max(0, maxTotal - LIMITS.MAX_GPA_MILLI);
          lines.push(
            [
              sanitizeName(a.name || ""),
              a.email || "",
              a.examTitle || a.examId,
              a.examSubject || "",
              a.status || "",
              a.gradedAt ? formatMilli(a.examMarksMilli || 0, 2) : "",
              formatMilli(examMax),
              a.gpaSnapshot?.ssc ?? "",
              a.gpaSnapshot?.hsc ?? "",
              a.gpaSnapshot?.gpaMarks ?? "",
              a.gradedAt ? formatMilli(a.totalScoreMilli || 0, 2) : "",
              formatMilli(maxTotal),
              a.correct ?? "",
              a.wrong ?? "",
              a.skipped ?? "",
              a.accuracy ?? "",
              a.timeTakenSeconds ?? "",
              a.tabSwitchCount ?? 0,
              Boolean(a.autoSubmitted),
              Boolean(a.lateSubmit),
              Boolean(a.verified),
              Boolean(a.scoreMismatch),
              formatDateTime(a.startedAt),
              a.submittedAt ? formatDateTime(a.submittedAt) : "",
            ]
              .map(csvCell)
              .join(",")
          );
        }
        downloadFile(`ju-d-attempts-${new Date().toISOString().slice(0, 10)}.csv`, `\uFEFF${lines.join("\n")}`, "text/csv;charset=utf-8");
      },
    },
    icon("download", 14),
    el("span", { text: "Export CSV" })
  );

  searchInput.oninput = () => { state.attemptSearch = searchInput.value; state.attemptPage = 1; draw(); };
  examSel.onchange = () => { state.attemptExam = examSel.value; state.attemptPage = 1; draw(); };
  sortSel.onchange = () => { state.attemptSort = sortSel.value; state.attemptPage = 1; draw(); };

  $("adminRoot").replaceChildren(
    el(
      "div",
      { class: "admin-toolbar" },
      el("div", { class: "row-wrap", style: { flex: "1" } }, searchInput, examSel, sortSel),
      el("div", { class: "row-wrap", style: { gap: "8px" } }, verifyAllBtn, exportCsvBtn)
    ),
    host
  );
  draw();
}

/* ==================== STUDENTS TAB ==================== */
function renderStudents() {
  const attemptCounts = new Map();
  for (const a of state.attempts) {
    attemptCounts.set(a.uid, (attemptCounts.get(a.uid) || 0) + 1);
  }

  const searchInput = el("input", {
    type: "search",
    class: "input",
    placeholder: "Search students by name or email...",
    value: state.studentSearch,
    style: { maxWidth: "300px" },
  });

  const host = el("div");
  const draw = () => {
    const q = state.studentSearch.trim().toLowerCase();
    const filtered = state.users.filter((u) => {
      if (q && !`${u.name || ""} ${u.email || ""}`.toLowerCase().includes(q)) return false;
      return true;
    });

    if (!filtered.length) {
      host.replaceChildren(
        createEmptyState({
          title: "No students found",
          description: "Verified users appear here automatically after signing in.",
        })
      );
      return;
    }

    host.replaceChildren(
      el(
        "div",
        { class: "table-wrap" },
        el(
          "table",
          { class: "data-table" },
          el(
            "thead",
            {},
            el("tr", {}, el("th", { text: "Student" }), el("th", { text: "Email" }), el("th", { text: "Role" }), el("th", { text: "GPA (SSC / HSC → Marks)" }), el("th", { text: "Attempts" }), el("th", { text: "Last Login" }), el("th", { text: "Action" }))
          ),
          el(
            "tbody",
            {},
            ...filtered.map((u) => {
              const gpaNode = hasValidGpa(u)
                ? el(
                    "div",
                    { class: "row-wrap", style: { gap: "6px" } },
                    el("span", {
                      class: "mono text-xs tnum",
                      text: `${Number(u.gpa.ssc).toFixed(2)} / ${Number(u.gpa.hsc).toFixed(2)} → ${Number(u.gpa.gpaMarks).toFixed(2)}/10`,
                    }),
                    u.attemptsStarted ? el("span", { class: "chip-static", text: "Locked" }) : null
                  )
                : el("span", { class: "text-xs muted", text: "Not set" });

              return el(
                "tr",
                {},
                el(
                  "td",
                  {},
                  el("div", { class: "row", style: { gap: "10px" } }, createAvatar(u.name || u.email, u.photoURL), el("span", { class: "font-semibold", text: sanitizeName(u.name || u.email) }))
                ),
                el("td", { class: "text-xs", text: u.email || "—" }),
                el(
                  "td",
                  {},
                  el("span", {
                    class: u.role === "admin" ? "chip-static chip-primary" : "chip-static",
                    text: u.role === "admin" ? "Admin" : "Student",
                  })
                ),
                el("td", {}, gpaNode),
                el("td", { class: "mono text-xs tnum", text: String(attemptCounts.get(u.id) || 0) }),
                el("td", { class: "text-xs muted", text: formatDateTime(u.lastLoginAt || u.createdAt) }),
                el(
                  "td",
                  {},
                  el("button", {
                    type: "button",
                    class: "btn btn-secondary btn-sm",
                    text: "Edit GPA",
                    onClick: () => {
                      openGpaModal({
                        initial: hasValidGpa(u) ? u.gpa : null,
                        title: `Edit GPA — ${sanitizeName(u.name || u.email)}`,
                        subtitle: "Updating GPA affects future attempts. Existing attempts retain their saved GPA snapshot.",
                        onSave: async (calc) => {
                          await adminUpdateStudentGpa(u.id, calc);
                          u.gpa = { ...calc };
                          draw();
                        },
                      });
                    },
                  })
                )
              );
            })
          )
        )
      )
    );
  };

  searchInput.oninput = () => { state.studentSearch = searchInput.value; draw(); };

  $("adminRoot").replaceChildren(
    el("div", { class: "admin-toolbar" }, searchInput),
    host
  );
  draw();
}

function renderDisplayOrder() {
  const subject = el("select", { class: "select", "aria-label": "Filter by subject" },
    el("option", { value: "all", selected: state.orderSubject === "all", text: "All subjects" }),
    ...SUBJECTS.map((s) => el("option", { value: s, selected: state.orderSubject === s, text: s }))
  );
  const status = el("select", { class: "select", "aria-label": "Filter by status" },
    el("option", { value: "published", selected: state.orderStatus === "published", text: "Published" }),
    el("option", { value: "all", selected: state.orderStatus === "all", text: "All statuses" }),
    el("option", { value: "draft", selected: state.orderStatus === "draft", text: "Draft" }),
    el("option", { value: "archived", selected: state.orderStatus === "archived", text: "Archived" })
  );
  const list = el("div", { class: "exam-order-list", role: "list" });
  let orderedItems = null;
  const globalOrder = () => state.exams.slice().sort((a, b) => {
    const ah = a.displayOrder != null && Number.isFinite(Number(a.displayOrder));
    const bh = b.displayOrder != null && Number.isFinite(Number(b.displayOrder));
    if (ah || bh) {
      const diff = (ah ? Number(a.displayOrder) : Number.MAX_SAFE_INTEGER) - (bh ? Number(b.displayOrder) : Number.MAX_SAFE_INTEGER);
      if (diff) return diff;
    }
    return toMillis(b.createdAt) - toMillis(a.createdAt);
  });
  const save = el("button", { type: "button", class: "btn btn-primary", text: "Save display order", onClick: async () => {
    if (!state.orderItems.length) return;
    setButtonLoading(save, true);
    try {
      const all = globalOrder();
      const ids = new Set(state.orderItems.map((exam) => exam.id));
      const slots = all.map((exam, index) => ids.has(exam.id) ? index : -1).filter((index) => index >= 0);
      slots.forEach((slot, index) => { all[slot] = state.orderItems[index]; });
      await saveExamDisplayOrder(all.map((exam) => exam.id));
      all.forEach((exam, index) => { exam.displayOrder = index + 1; });
      toast("Exam card order saved. My Exams will use this order.", "success");
    } catch (err) { toast(formatError(err), "danger"); }
    finally { setButtonLoading(save, false); }
  }});
  const draw = () => {
    const items = orderedItems || globalOrder().filter((exam) =>
      (state.orderSubject === "all" || exam.subject === state.orderSubject) &&
      (state.orderStatus === "all" || exam.status === state.orderStatus)
    );
    state.orderItems = items.slice();
    list.replaceChildren(...items.map((exam, index) => {
      const row = el("div", { class: "exam-order-item", draggable: "true", role: "listitem" },
        el("span", { class: "exam-order-grip", text: "⠿", "aria-hidden": "true" }),
        el("span", { class: "exam-order-index mono", text: String(index + 1) }),
        el("div", { class: "exam-order-info" }, el("strong", { text: exam.title || exam.id }), el("span", { class: "text-xs muted", text: (exam.subject || "—") + " · " + (exam.status || "draft") })),
        el("span", { class: "text-xs muted", text: "Drag to move" })
      );
      row.addEventListener("dragstart", (event) => { event.dataTransfer.setData("text/plain", exam.id); event.dataTransfer.effectAllowed = "move"; row.classList.add("is-dragging"); });
      row.addEventListener("dragend", () => row.classList.remove("is-dragging"));
      row.addEventListener("dragover", (event) => { event.preventDefault(); row.classList.add("is-drop-target"); });
      row.addEventListener("dragleave", () => row.classList.remove("is-drop-target"));
      row.addEventListener("drop", (event) => {
        event.preventDefault(); row.classList.remove("is-drop-target");
        const from = state.orderItems.findIndex((item) => item.id === event.dataTransfer.getData("text/plain"));
        const to = state.orderItems.findIndex((item) => item.id === exam.id);
        if (from < 0 || to < 0 || from === to) return;
        orderedItems = state.orderItems.slice();
        const [moved] = orderedItems.splice(from, 1); orderedItems.splice(to, 0, moved);
        draw();
      });
      return row;
    }));
    save.disabled = !items.length;
  };
  subject.addEventListener("change", () => { state.orderSubject = subject.value; orderedItems = null; draw(); });
  status.addEventListener("change", () => { state.orderStatus = status.value; orderedItems = null; draw(); });
  $("adminRoot").replaceChildren(el("section", { class: "card stack-4" },
    el("div", {}, el("h2", { text: "My Exams card order" }), el("p", { class: "muted text-sm", text: "Drag exams up or down to choose which cards appear first on the student dashboard. Filter by subject or status, then save." })),
    el("div", { class: "admin-toolbar" }, subject, status, save), list
  ));
  draw();
}

function renderActiveTab() {
  if (state.activeTab === "dashboard") renderDashboard();
  else if (state.activeTab === "exams") renderExams();
  else if (state.activeTab === "order") renderDisplayOrder();
  else if (state.activeTab === "editor") renderEditor();
  else if (state.activeTab === "attempts") renderAttempts();
  else if (state.activeTab === "students") renderStudents();
}

watchAuth({
  mode: "admin",
  onReady: async ({ user, isAdmin }) => {
    state.user = user;
    if (!githubWatcherBound) {
      githubWatcherBound = true;
      onGitHubStateChange(() => {
        if (state.activeTab === "editor" && typeof activeEditorSyncStorage === "function") {
          activeEditorSyncStorage();
        }
      });
    }
    probeGitHubStatus(user).catch(() => {});
    renderHeader($("siteHeader"), {
      user,
      isAdmin,
      active: "admin",
      onSignOut: performSignOut,
    });

    const tablist = $("adminTabs");
    tablist.querySelectorAll("[data-admin-tab]").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.getAttribute("data-admin-tab")));
    });
    window.addEventListener("resize", () => updateTabIndicator(tablist));

    $("quickCreateExamBtn").addEventListener("click", () => {
      state.editor = createBlankEditor();
      switchTab("editor");
    });

    const cached = sessionCacheGet("admin_data", 60000);
    const usedCache = Boolean(
      cached &&
        cached.uid === user.uid &&
        Array.isArray(cached.exams) &&
        Array.isArray(cached.attempts) &&
        Array.isArray(cached.users)
    );
    if (usedCache) {
      state.exams = cached.exams;
      state.attempts = cached.attempts;
      state.users = cached.users;
      renderActiveTab();
    } else {
      $("adminRoot").replaceChildren(
        el(
          "div",
          { class: "card row", style: { justifyContent: "center", paddingBlock: "48px" } },
          el("div", { class: "spinner", "aria-hidden": "true" }),
          el("span", { class: "muted", text: "Loading admin dashboard..." })
        )
      );
    }

    requestAnimationFrame(() => updateTabIndicator(tablist));
    try {
      await refreshAllData();
      const editing = state.activeTab === "editor";
      const activeEl = document.activeElement;
      const typingInside =
        activeEl &&
        $("adminRoot").contains(activeEl) &&
        ["INPUT", "TEXTAREA", "SELECT"].includes(activeEl.tagName);
      if (!editing && !typingInside) {
        renderActiveTab();
      }
    } catch (err) {
      if (!usedCache) {
        showAdminError(formatError(err));
        $("adminRoot").replaceChildren();
      } else {
        showAdminError(`Showing cached dashboard — refresh failed: ${formatError(err)}`);
      }
    }
  },
});

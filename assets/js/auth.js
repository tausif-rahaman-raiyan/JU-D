/**
 * Landing page controller (index.html):
 * - Split-screen Sign In / Sign Up / Forgot Password / Verify Email flows
 * - Student Home Dashboard: GPA summary/modal, subject filter chips, search, live published exams
 */
import {
  GoogleAuthProvider,
  createUserWithEmailAndPassword,
  reload,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  updateProfile,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { auth, isFirebaseConfigured } from "./firebase-init.js";
import {
  getCachedUserProfile,
  listUserAttempts,
  saveStudentGpa,
  subscribePublishedExams,
} from "./db.js?v=20261220-display-order-v2";
import { performSignOut, watchAuth } from "./guard.js";
import { cacheClear, clearAuthHint, sessionCacheGet } from "./state.js";
import {
  createEmptyState,
  icon,
  openGpaModal,
  renderExamSkeletons,
  renderHeader,
  setButtonLoading,
  toast,
  updateTabIndicator,
  wireThemeButton,
} from "./ui.js?v=20261220-theme-view-transition-v2";
import {
  $,
  EMAIL_PATTERN,
  LIMITS,
  SUBJECTS,
  el,
  formatError,
  formatMilli,
  getExamMarks,
  getExamWindowState,
  getPasswordStrength,
  hasValidGpa,
  sanitizeName,
} from "./utils.js?v=20261217-previous-year-question-v1";

const RESEND_COOLDOWN_SEC = 60;
const RESEND_VERIFY_KEY = "jud_verify_resend_until";
const RESEND_RESET_KEY = "jud_reset_resend_until";

let failedAuthAttempts = 0;
let throttleUntil = 0;
let currentProfile = null;
let currentUser = null;
let currentIsAdmin = false;
let examsUnsub = null;
let allPublishedExams = [];
let attemptsByExam = new Map();
let activeSubject = "All";
let searchTerm = "";
let gpaPrompted = false;
let profileLoaded = false;
let authVerified = false;
let activeProfilePromise = null;

function checkThrottle() {
  const now = Date.now();
  if (now < throttleUntil) {
    const secs = Math.ceil((throttleUntil - now) / 1000);
    return `Too many failed attempts. Please wait ${secs} seconds and try again.`;
  }
  return null;
}

function recordAuthFailure() {
  failedAuthAttempts += 1;
  if (failedAuthAttempts >= 5) {
    const wait = Math.min(60, (failedAuthAttempts - 4) * 15);
    throttleUntil = Date.now() + wait * 1000;
  }
}

function resetAuthThrottle() {
  failedAuthAttempts = 0;
  throttleUntil = 0;
}

function showAuthSubView(view) {
  $("authFormsView").hidden = view !== "forms";
  $("forgotView").hidden = view !== "forgot";
  $("verifyView").hidden = view !== "verify";
  if (view === "forms") {
    requestAnimationFrame(() => updateTabIndicator($("authTabs")));
  }
}

function startCooldown(button, storageKey, defaultLabel) {
  const tick = () => {
    let until = 0;
    try { until = Number(localStorage.getItem(storageKey) || 0); } catch { until = 0; }
    const left = Math.ceil((until - Date.now()) / 1000);
    const label = button.querySelector(".btn-label") || button;
    if (left > 0) {
      button.disabled = true;
      label.textContent = `${defaultLabel} (${left}s)`;
      setTimeout(tick, 500);
    } else {
      button.disabled = false;
      label.textContent = defaultLabel;
    }
  };
  tick();
}

function markCooldown(storageKey, seconds = RESEND_COOLDOWN_SEC) {
  try {
    localStorage.setItem(storageKey, String(Date.now() + seconds * 1000));
  } catch {
    // ignore
  }
}

function initAuthControls() {
  wireThemeButton($("authThemeBtn"));

  // Sliding underline tabs
  const tabs = $("authTabs");
  const tabBtns = tabs.querySelectorAll('[role="tab"]');
  tabBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.authTab;
      tabBtns.forEach((b) => b.setAttribute("aria-selected", String(b === btn)));
      $("panelSignIn").hidden = mode !== "in";
      $("panelSignUp").hidden = mode !== "up";
      $("authHeading").textContent = mode === "in" ? "Welcome back" : "Create your account";
      $("authSubheading").textContent =
        mode === "in"
          ? "Sign in with your email or Google account to continue."
          : "Use any email provider (Gmail, Outlook, Yahoo, university mail) or Google.";
      updateTabIndicator(tabs);
    });
  });
  window.addEventListener("resize", () => updateTabIndicator(tabs));

  // Password show/hide eye toggles
  document.querySelectorAll("[data-pw-toggle]").forEach((btn) => {
    const target = $(btn.dataset.pwToggle);
    btn.replaceChildren(icon("eye", 18));
    btn.addEventListener("click", () => {
      const isHidden = target.type === "password";
      target.type = isHidden ? "text" : "password";
      btn.replaceChildren(icon(isHidden ? "eyeOff" : "eye", 18));
      btn.setAttribute("aria-label", isHidden ? "Hide password" : "Show password");
    });
  });

  // Password strength meter
  $("signUpPassword").addEventListener("input", () => {
    const { score, label } = getPasswordStrength($("signUpPassword").value);
    $("pwStrength").dataset.score = String(score);
    $("pwStrengthLabel").textContent = label;
    if ($("signUpConfirm").value) validateConfirm();
  });

  const validateConfirm = () => {
    const match = $("signUpPassword").value === $("signUpConfirm").value;
    $("signUpConfirmErr").textContent = match ? "" : "Passwords do not match.";
    $("signUpConfirm").setAttribute("aria-invalid", String(!match));
    return match;
  };
  $("signUpConfirm").addEventListener("input", validateConfirm);

  // Sign In
  $("signInForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errBox = $("signInFormErr");
    errBox.hidden = true;
    const email = $("signInEmail").value.trim();
    const password = $("signInPassword").value;

    $("signInEmailErr").textContent = EMAIL_PATTERN.test(email) ? "" : "Enter a valid email address.";
    $("signInEmail").setAttribute("aria-invalid", String(!EMAIL_PATTERN.test(email)));
    $("signInPasswordErr").textContent = password ? "" : "Enter your password.";
    $("signInPassword").setAttribute("aria-invalid", String(!password));
    if (!EMAIL_PATTERN.test(email) || !password) return;

    const throttleMsg = checkThrottle();
    if (throttleMsg) {
      errBox.textContent = throttleMsg;
      errBox.hidden = false;
      return;
    }
    if (!isFirebaseConfigured || !auth) return;

    const btn = $("signInSubmit");
    setButtonLoading(btn, true);
    try {
      await signInWithEmailAndPassword(auth, email, password);
      resetAuthThrottle();
    } catch (err) {
      recordAuthFailure();
      errBox.textContent = formatError(err);
      errBox.hidden = false;
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Sign Up
  $("signUpForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errBox = $("signUpFormErr");
    errBox.hidden = true;
    const name = $("signUpName").value.trim().slice(0, LIMITS.MAX_NAME);
    const email = $("signUpEmail").value.trim();
    const password = $("signUpPassword").value;

    const nameOk = name.length >= 2;
    const emailOk = EMAIL_PATTERN.test(email);
    const pwOk = password.length >= 8;
    const confirmOk = validateConfirm();

    $("signUpNameErr").textContent = nameOk ? "" : "Enter your full name (at least 2 characters).";
    $("signUpName").setAttribute("aria-invalid", String(!nameOk));
    $("signUpEmailErr").textContent = emailOk ? "" : "Enter a valid email address.";
    $("signUpEmail").setAttribute("aria-invalid", String(!emailOk));
    $("signUpPasswordErr").textContent = pwOk ? "" : "Password must be at least 8 characters.";
    $("signUpPassword").setAttribute("aria-invalid", String(!pwOk));
    if (!nameOk || !emailOk || !pwOk || !confirmOk || !isFirebaseConfigured || !auth) return;

    const btn = $("signUpSubmit");
    setButtonLoading(btn, true);
    try {
      const cred = await createUserWithEmailAndPassword(auth, email, password);
      await updateProfile(cred.user, { displayName: name });
      await sendEmailVerification(cred.user);
      markCooldown(RESEND_VERIFY_KEY);
      renderVerifyView(cred.user);
      toast("Account created. Check your email for the verification link.", "success");
    } catch (err) {
      errBox.textContent = formatError(err);
      errBox.hidden = false;
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Google Sign In (popup first; falls back to redirect only outside cross-origin iframes)
  document.querySelectorAll("[data-google-btn]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!isFirebaseConfigured || !auth) return;
      const errBox = $("panelSignIn").hidden ? $("signUpFormErr") : $("signInFormErr");
      errBox.hidden = true;
      setButtonLoading(btn, true);
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      try {
        await signInWithPopup(auth, provider);
        resetAuthThrottle();
      } catch (err) {
        if (err?.code === "auth/popup-blocked") {
          let inIframe = false;
          try { inIframe = window.self !== window.top; } catch { inIframe = true; }
          if (!inIframe) {
            await signInWithRedirect(auth, provider);
            return;
          }
        }
        errBox.textContent = formatError(err);
        errBox.hidden = false;
      } finally {
        setButtonLoading(btn, false);
      }
    });
  });

  // Forgot Password
  let lastResetEmail = "";
  $("openForgotBtn").addEventListener("click", () => {
    $("forgotEmail").value = $("signInEmail").value.trim();
    $("forgotErr").hidden = true;
    $("forgotSuccess").hidden = true;
    $("forgotForm").hidden = false;
    showAuthSubView("forgot");
  });

  $("backToSignInBtn").addEventListener("click", () => showAuthSubView("forms"));

  const triggerReset = async (email, btn) => {
    $("forgotErr").hidden = true;
    setButtonLoading(btn, true);
    try {
      await sendPasswordResetEmail(auth, email);
      lastResetEmail = email;
      markCooldown(RESEND_RESET_KEY);
      $("forgotForm").hidden = true;
      $("forgotSuccess").hidden = false;
      $("forgotSuccessText").textContent = `We sent a password reset link to ${email}. If you do not see it, check your spam folder.`;
      startCooldown($("forgotResendBtn"), RESEND_RESET_KEY, "Resend reset link");
    } catch (err) {
      $("forgotErr").textContent = formatError(err);
      $("forgotErr").hidden = false;
    } finally {
      setButtonLoading(btn, false);
    }
  };

  $("forgotForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = $("forgotEmail").value.trim();
    const ok = EMAIL_PATTERN.test(email);
    $("forgotEmailErr").textContent = ok ? "" : "Enter a valid email address.";
    $("forgotEmail").setAttribute("aria-invalid", String(!ok));
    if (!ok || !auth) return;
    await triggerReset(email, $("forgotSubmit"));
  });

  $("forgotResendBtn").addEventListener("click", async () => {
    if (!lastResetEmail || !auth) return;
    await triggerReset(lastResetEmail, $("forgotResendBtn"));
  });

  // Verify email actions
  $("checkVerifiedBtn").addEventListener("click", async () => {
    if (!auth?.currentUser) return;
    const btn = $("checkVerifiedBtn");
    const status = $("verifyStatus");
    status.hidden = true;
    setButtonLoading(btn, true);
    try {
      await reload(auth.currentUser);
      if (auth.currentUser.emailVerified) {
        await auth.currentUser.getIdToken(true);
        clearAuthHint();
        cacheClear();
        location.reload();
      } else {
        status.className = "banner banner-warning text-xs";
        status.textContent = "Not verified yet. Open the verification link in your inbox, then click this button again.";
        status.hidden = false;
      }
    } catch (err) {
      status.className = "banner banner-danger text-xs";
      status.textContent = formatError(err);
      status.hidden = false;
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("resendVerifyBtn").addEventListener("click", async () => {
    if (!auth?.currentUser) return;
    const btn = $("resendVerifyBtn");
    const status = $("verifyStatus");
    status.hidden = true;
    setButtonLoading(btn, true);
    try {
      await sendEmailVerification(auth.currentUser);
      markCooldown(RESEND_VERIFY_KEY);
      status.className = "banner banner-success text-xs";
      status.textContent = "A fresh verification link has been sent to your email.";
      status.hidden = false;
      startCooldown(btn, RESEND_VERIFY_KEY, "Resend email");
    } catch (err) {
      status.className = "banner banner-danger text-xs";
      status.textContent = formatError(err);
      status.hidden = false;
    } finally {
      setButtonLoading(btn, false);
    }
  });

  $("switchEmailBtn").addEventListener("click", async () => {
    clearAuthHint();
    cacheClear();
    if (auth) await signOut(auth);
    showAuthSubView("forms");
  });
}

function renderVerifyView(user) {
  $("authShell").hidden = false;
  $("homeShell").hidden = true;
  $("verifyEmailText").textContent = `We sent a verification email to ${user.email}.`;
  $("verifyStatus").hidden = true;
  showAuthSubView("verify");
  startCooldown($("resendVerifyBtn"), RESEND_VERIFY_KEY, "Resend email");
}

// ---------------------------------------------------------------------------
// Student Home Dashboard
// ---------------------------------------------------------------------------

function promptGpa(required) {
  openGpaModal({
    initial: hasValidGpa(currentProfile) ? currentProfile.gpa : null,
    required,
    onSave: async (calc) => {
      await saveStudentGpa(currentUser.uid, calc);
      currentProfile = { ...currentProfile, gpa: calc };
      renderGpaSummary();
    },
  });
}

function renderGpaSummary() {
  const bar = $("gpaSummaryBar");
  if (!bar) return;
  const editBtn = $("editGpaBtn");
  // Keep GPA actions inside the GPA summary card rather than in the page heading.
  if (editBtn) editBtn.hidden = true;

  if (currentIsAdmin && !hasValidGpa(currentProfile)) {
    bar.hidden = false;
    bar.replaceChildren(
      el("div", {}, el("strong", { text: "GPA not set" }), el("p", { class: "text-xs muted mt-2", text: "You can optionally add SSC and HSC GPA details." })),
      el("button", { type: "button", class: "btn btn-secondary btn-sm", text: "Update GPA", onClick: () => promptGpa(false) })
    );
    return;
  }

  if (!hasValidGpa(currentProfile)) {
    bar.hidden = false;
    bar.replaceChildren(
      el("div", {}, el("strong", { text: "GPA required before your first exam" }), el("p", { class: "text-xs muted mt-2", text: "Save your SSC and HSC GPA (worth 10 out of 100 total marks) to unlock exam attempts." })),
      el("button", { type: "button", class: "btn btn-primary btn-sm", text: "Update GPA", onClick: () => promptGpa(false) })
    );
    return;
  }

  const g = currentProfile.gpa;
  bar.hidden = false;
  bar.replaceChildren(
    el("div", { class: "row-wrap", style: { gap: "20px" } },
      el("div", {}, el("span", { class: "text-xs muted", text: "SSC GPA" }), el("div", { class: "mono font-semibold", text: g.ssc.toFixed(2) })),
      el("div", {}, el("span", { class: "text-xs muted", text: "HSC GPA" }), el("div", { class: "mono font-semibold", text: g.hsc.toFixed(2) })),
      el("div", {}, el("span", { class: "text-xs muted", text: "GPA Marks" }), el("div", { class: "mono font-semibold", text: `${g.gpaMarks.toFixed(2)} / 10` }))
    ),
    el("button", { type: "button", class: "btn btn-secondary btn-sm", text: "Update GPA", onClick: () => promptGpa(false) })
  );
}

function canonicalSubject(subject) {
  const value = String(subject || "").trim().toLowerCase();
  if (/^chem(?:istry)?\s*1st$/.test(value) || /^chem(?:istry)?\s*first$/.test(value)) return "Chemistry 1st";
  if (/^chem(?:istry)?\s*2nd$/.test(value) || /^chem(?:istry)?\s*second$/.test(value)) return "Chemistry 2nd";
  return subject || "General";
}

function subjectFilterKey(label) {
  return String(label || "general").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function renderSubjectChips() {
  const wrap = $("subjectChips");
  if (!wrap) return;
  const filters = [
    "All",
    "Previous year question",
    "Botany",
    "Zoology",
    "Chemistry 1st",
    "Chemistry 2nd",
    "IQ",
    "Bengali",
    "English",
  ];
  wrap.replaceChildren(
    ...filters.map((label) => {
      const key = subjectFilterKey(label);
      return el("button", {
        type: "button",
        class: `chip subject-filter-chip filter-${key}`,
        "aria-pressed": String(activeSubject === label),
        text: label,
        onClick: () => {
          activeSubject = label;
          renderSubjectChips();
          renderExamCards();
        },
      });
    })
  );
}

function isPreviousYearQuestion(exam) {
  const text = `${exam.title || ""} ${exam.id || ""} ${exam.description || ""} ${exam.category || ""} ${exam.type || ""}`.toLowerCase();
  return /previous[\s_-]*year|past[\s_-]*year|past[\s_-]*paper|previous[\s_-]*question|\bpyq\b/.test(text);
}

function getExamSeasonYear(exam) {
  const text = `${exam.title || ""} ${exam.id || ""} ${exam.description || ""}`;
  const range = text.match(/\b(20\d{2})\s*[-/–—]\s*(?:20)?(\d{2})\b/);
  if (range) return Number(range[1]);
  const years = [...text.matchAll(/\b20\d{2}\b/g)].map((m) => Number(m[0]));
  return years.length ? Math.max(...years) : 0;
}

function compareExamSerial(a, b) {
  const aPrevious = isPreviousYearQuestion(a);
  const bPrevious = isPreviousYearQuestion(b);
  if (aPrevious && bPrevious) {
    const seasonDiff = getExamSeasonYear(b) - getExamSeasonYear(a);
    if (seasonDiff) return seasonDiff;
  }
  const serial = (exam) => {
    const title = String(exam.title || "");
    const model = title.match(/model\s*test\s*[-#:]?\s*(\d+)/i);
    if (model) return Number(model[1]);
    const trailing = title.match(/(\d+)\s*$/);
    return trailing ? Number(trailing[1]) : Number.MAX_SAFE_INTEGER;
  };
  const serialDiff = serial(a) - serial(b);
  if (serialDiff) return serialDiff;
  return String(a.title || "").localeCompare(String(b.title || ""), undefined, { numeric: true, sensitivity: "base" });
}

function renderExamCards() {
  const grid = $("examGrid");
  const term = searchTerm.trim().toLowerCase();
  const filtered = allPublishedExams.filter((exam) => {
    if (activeSubject === "Previous year question" && !isPreviousYearQuestion(exam)) return false;
    if (activeSubject !== "All" && activeSubject !== "Previous year question" && canonicalSubject(exam.subject) !== activeSubject) return false;
    if (term) {
      const hay = `${exam.title || ""} ${exam.subject || ""} ${exam.description || ""}`.toLowerCase();
      if (!hay.includes(term)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    const ah = a.displayOrder != null && Number.isFinite(Number(a.displayOrder));
    const bh = b.displayOrder != null && Number.isFinite(Number(b.displayOrder));
    if (ah || bh) {
      const diff = (ah ? Number(a.displayOrder) : Number.MAX_SAFE_INTEGER) - (bh ? Number(b.displayOrder) : Number.MAX_SAFE_INTEGER);
      if (diff) return diff;
    }
    return compareExamSerial(a, b);
  });
  $("examCountLabel").textContent = `${filtered.length} of ${allPublishedExams.length} published`;

  if (!filtered.length) {
    const clearBtn =
      activeSubject !== "All" || term
        ? el("button", {
            type: "button",
            class: "btn btn-secondary btn-sm mt-2",
            text: "Clear filters",
            onClick: () => {
              activeSubject = "All";
              searchTerm = "";
              $("examSearch").value = "";
              renderSubjectChips();
              renderExamCards();
            },
          })
        : null;
    grid.replaceChildren(
      createEmptyState({
        title: allPublishedExams.length ? "No exams match your filter" : "No published exams yet",
        description: allPublishedExams.length
          ? "Try switching the subject filter or adjusting your search keywords."
          : "Published JU-D model tests will appear here automatically once the administrator publishes them.",
        action: clearBtn,
      })
    );
    return;
  }

  grid.replaceChildren(
    ...filtered.map((exam) => {
      const marks = getExamMarks(exam);
      const attempts = attemptsByExam.get(exam.id) || [];
      const activeAttempt = attempts.find((item) => item.status === "in_progress");
      const completedAttempts = attempts.filter((item) => item.status === "submitted");
      const latestCompleted = completedAttempts[0] || null;
      const attemptNumberFor = (item) => {
        const index = attempts.findIndex((entry) => entry.id === item?.id);
        return index >= 0 ? attempts.length - index : 0;
      };
      const activeAttemptNumber = attemptNumberFor(activeAttempt);
      const completedAttemptNumber = attemptNumberFor(latestCompleted);
      const win = getExamWindowState(exam);

      let statusNode;
      let actionNode;
      const startButton = el("button", {
        type: "button",
        class: "btn btn-primary btn-sm",
        disabled: !win.open || Boolean(activeAttempt),
        text: activeAttempt ? "Resume" : "Start exam",
        onClick: async () => {
          if (!authVerified) { location.href = `./exam.html?exam=${encodeURIComponent(exam.id)}`; return; }
          if (!profileLoaded && activeProfilePromise) await activeProfilePromise;
          if (profileLoaded && !hasValidGpa(currentProfile) && !currentIsAdmin) { promptGpa(true); return; }
          location.href = `./exam.html?exam=${encodeURIComponent(exam.id)}`;
        },
      });

      if (activeAttempt) {
        statusNode = el("span", { class: "chip-static chip-warning", text: `Attempt ${activeAttemptNumber || attempts.length} · In progress` });
        startButton.disabled = false;
        actionNode = startButton;
      } else if (latestCompleted) {
        statusNode = null;
        const viewButton = el("a", { class: "btn btn-secondary btn-sm", href: `./result.html?exam=${encodeURIComponent(exam.id)}&attempt=${encodeURIComponent(latestCompleted.id)}`, text: "View result" });
        actionNode = el("div", { class: "exam-card-actions", style: { display: "inline-flex", flexDirection: "row", flexWrap: "nowrap", alignItems: "center", justifyContent: "flex-end", gap: "10px", whiteSpace: "nowrap", flexShrink: "0" } }, viewButton, startButton);
      } else {
        statusNode = el("span", { class: win.open ? "chip-static" : "chip-static chip-warning", text: win.open ? "Not attempted" : win.state === "upcoming" ? "Upcoming" : "Closed" });
        actionNode = startButton;
      }

      const displaySubject = canonicalSubject(exam.subject);
      const cardColourKey = activeSubject === "Previous year question"
        ? "previous-year-question"
        : subjectFilterKey(displaySubject);
      return el(
        "article",
        { class: `exam-card exam-card-subject-${cardColourKey}`, "data-subject": displaySubject },
        el(
          "div",
          { class: "row-between" },
          el("span", { class: `chip-static subject-tag subject-tag-${subjectFilterKey(displaySubject)}`, text: displaySubject }),
          win.label ? el("span", { class: "text-xs muted", text: win.label }) : null
        ),
        el("h3", { text: exam.title }),
        exam.description ? el("p", { class: "exam-card-desc", text: exam.description }) : null,
        el(
          "div",
          { class: "exam-card-meta mono" },
          el("span", { text: `${marks.totalQuestions} Q` }),
          el("span", { "aria-hidden": "true", text: "|" }),
          el("span", { text: `${formatMilli(marks.totalMarksMilli)} marks` }),
          el("span", { "aria-hidden": "true", text: "|" }),
          el("span", { text: `${exam.durationMinutes || LIMITS.DEFAULT_DURATION_MIN} min` })
        ),
        el("div", { class: "exam-card-foot", style: { display: "flex", flexWrap: "nowrap", alignItems: "center", justifyContent: latestCompleted ? "flex-end" : "space-between", gap: "12px" } }, statusNode, actionNode)
      );
    })
  );
}

function groupAttemptsByExam(attempts) {
  const grouped = new Map();
  const list = Array.isArray(attempts) ? attempts : [];
  for (const item of list) {
    if (!item || typeof item.examId !== "string") continue;
    const group = grouped.get(item.examId) || [];
    group.push(item);
    grouped.set(item.examId, group);
  }
  for (const group of grouped.values()) {
    group.sort((a, b) => {
      const aTime = Number(a.submittedAt?.toMillis?.() ?? a.startedAt?.toMillis?.() ?? a.submittedAt ?? a.startedAt ?? 0);
      const bTime = Number(b.submittedAt?.toMillis?.() ?? b.startedAt?.toMillis?.() ?? b.submittedAt ?? b.startedAt ?? 0);
      return bTime - aTime;
    });
  }
  return grouped;
}

function hydrateCachedHome(uid) {
  renderSubjectChips();
  const cachedAttempts = sessionCacheGet(`user_attempts_${uid}`, 180000);
  if (Array.isArray(cachedAttempts)) {
    attemptsByExam = groupAttemptsByExam(cachedAttempts);
  }
  const cachedExams = sessionCacheGet("published_exams", 180000);
  if (Array.isArray(cachedExams) && cachedExams.length) {
    allPublishedExams = cachedExams;
    renderExamCards();
    return true;
  }
  renderExamSkeletons($("examGrid"), 6);
  return false;
}

function mountStudentHomeHint(hint) {
  currentUser = hint;
  currentIsAdmin = hint.isAdmin;
  const cached = getCachedUserProfile(hint.uid);
  currentProfile =
    cached &&
    typeof cached.email === "string" &&
    cached.email.toLowerCase() === String(hint.email || "").toLowerCase()
      ? cached
      : null;
  profileLoaded = Boolean(currentProfile);
  authVerified = false;

  $("authShell").hidden = true;
  $("homeShell").hidden = false;

  const firstName = sanitizeName(currentProfile?.name || hint.displayName || hint.email).split(" ")[0];
  $("homeGreeting").textContent = `Welcome, ${firstName}`;

  renderHeader($("siteHeader"), {
    user: { ...hint, displayName: currentProfile?.name || hint.displayName, avatarDataUrl: currentProfile?.avatarDataUrl || null, gpa: currentProfile?.gpa || null },
    isAdmin: hint.isAdmin,
    active: "home",
    onSignOut: performSignOut,
  });

  if (profileLoaded) {
    renderGpaSummary();
  } else {
    $("gpaSummaryBar").hidden = true;
    if ($("editGpaBtn")) $("editGpaBtn").hidden = true;
  }

  hydrateCachedHome(hint.uid);
  $("examSearch").oninput = () => {
    searchTerm = $("examSearch").value;
    renderExamCards();
  };
}

async function mountStudentHome({ user, profile, profilePromise, isAdmin }) {
  currentUser = user;
  currentIsAdmin = isAdmin;
  authVerified = true;
  activeProfilePromise = profilePromise;
  currentProfile = profile;
  profileLoaded = Boolean(profile);

  $("authShell").hidden = true;
  $("homeShell").hidden = false;

  const firstName = sanitizeName(profile?.name || user.displayName || user.email).split(" ")[0];
  $("homeGreeting").textContent = `Welcome, ${firstName}`;

  renderHeader($("siteHeader"), {
    user: { ...user, displayName: profile?.name || user.displayName, avatarDataUrl: profile?.avatarDataUrl || null, gpa: profile?.gpa || null },
    isAdmin,
    active: "home",
    onSignOut: performSignOut,
  });

  const applyConfirmedProfile = (fresh) => {
    if (!fresh || currentUser?.uid !== user.uid || !authVerified) return;
    currentProfile = fresh;
    profileLoaded = true;
    const confirmedName = sanitizeName(fresh.name || user.displayName || user.email).split(" ")[0];
    $("homeGreeting").textContent = `Welcome, ${confirmedName}`;
    renderHeader($("siteHeader"), {
      user: { ...user, displayName: fresh.name || user.displayName, avatarDataUrl: fresh.avatarDataUrl || null, gpa: fresh.gpa || null },
      isAdmin,
      active: "home",
      onSignOut: performSignOut,
    });
    renderGpaSummary();
    if (!hasValidGpa(fresh) && !isAdmin && !gpaPrompted) {
      gpaPrompted = true;
      promptGpa(true);
    }
  };

  if (profileLoaded) {
    renderGpaSummary();
    if (!hasValidGpa(profile) && !isAdmin && !gpaPrompted) {
      gpaPrompted = true;
      promptGpa(true);
    }
  } else {
    const gpaSummaryBar = $("gpaSummaryBar");
    const editGpaBtn = $("editGpaBtn");
    if (gpaSummaryBar) gpaSummaryBar.hidden = true;
    if (editGpaBtn) editGpaBtn.hidden = true;
    if (profilePromise) {
      profilePromise.then(applyConfirmedProfile);
    }
  }

  let hasExamsLoaded = hydrateCachedHome(user.uid);

  $("examSearch").oninput = () => {
    searchTerm = $("examSearch").value;
    renderExamCards();
  };

  // Load user attempts and subscribe to published exams in parallel (no waterfall).
  listUserAttempts(user.uid)
    .then((attempts) => {
      attemptsByExam = groupAttemptsByExam(attempts);
      if (hasExamsLoaded) renderExamCards();
    })
    .catch((err) => {
      $("homeErrorBanner").textContent = formatError(err);
      $("homeErrorBanner").hidden = false;
    });

  if (examsUnsub) examsUnsub();
  examsUnsub = subscribePublishedExams(
    (exams) => {
      allPublishedExams = exams;
      hasExamsLoaded = true;
      $("homeErrorBanner").hidden = true;
      renderExamCards();
    },
    (err) => {
      $("homeErrorBanner").textContent = formatError(err);
      $("homeErrorBanner").hidden = false;
      if (!hasExamsLoaded) $("examGrid").replaceChildren();
    }
  );
}

window.addEventListener("pagehide", () => {
  if (examsUnsub) {
    examsUnsub();
    examsUnsub = null;
  }
});

initAuthControls();

watchAuth({
  mode: "index",
  onConfigMissing: (msg) => {
    $("authShell").hidden = false;
    $("homeShell").hidden = true;
    $("configErrorBanner").textContent = msg;
    $("configErrorBanner").hidden = false;
    showAuthSubView("forms");
    document.querySelectorAll("#authFormsView button, #authFormsView input").forEach((n) => {
      if (!n.matches('[role="tab"]')) n.disabled = true;
    });
  },
  onRedirectError: (msg) => {
    $("signInFormErr").textContent = msg;
    $("signInFormErr").hidden = false;
  },
  onHint: mountStudentHomeHint,
  onSignedOut: () => {
    if (examsUnsub) {
      examsUnsub();
      examsUnsub = null;
    }
    authVerified = false;
    profileLoaded = false;
    activeProfilePromise = null;
    currentUser = null;
    currentProfile = null;
    gpaPrompted = false;
    $("authShell").hidden = false;
    $("homeShell").hidden = true;
    showAuthSubView("forms");
  },
  onUnverified: (user) => {
    authVerified = false;
    profileLoaded = false;
    renderVerifyView(user);
  },
  onReady: mountStudentHome,
});

/**
 * Single onAuthStateChanged source of truth and route guard for every page.
 * Keeps data-auth-loading="true" until auth + redirect state resolve to prevent FOUC.
 */
import {
  getRedirectResult,
  onAuthStateChanged,
  reload,
  signOut,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { ADMIN_EMAIL, auth, configErrorMessage, isFirebaseConfigured } from "./firebase-init.js";
import { syncUserProfile } from "./db.js";
import { cacheClear } from "./state.js";
import { el, formatError } from "./utils.js";

/** @param {import('firebase/auth').User|null} user */
export function isVerifiedAdmin(user) {
  return Boolean(user && user.email === ADMIN_EMAIL && user.emailVerified === true);
}

/** Reveals the page once routing decisions finish. */
export function releaseAuthGate() {
  document.documentElement.removeAttribute("data-auth-loading");
}

/** Renders a full-page visible error when Firebase config is missing or fatal errors occur. */
export function showFatalBanner(message) {
  releaseAuthGate();
  const main = document.querySelector("main") || document.body;
  const card = el(
    "div",
    { class: "container page-main" },
    el(
      "div",
      { class: "banner banner-danger", role: "alert" },
      el("span", { text: message }),
      el("a", { href: "./index.html", class: "btn btn-secondary btn-sm", text: "Reload" })
    )
  );
  main.replaceChildren(card);
}

/** Installs global error boundaries so uncaught errors never silently break a page. */
export function installErrorBoundary() {
  if (window.__judErrorBoundaryInstalled) return;
  window.__judErrorBoundaryInstalled = true;
  window.addEventListener("unhandledrejection", (event) => {
    console.error("Unhandled promise rejection:", event.reason);
  });
}

/** Signs the user out cleanly and returns to index.html. */
export async function performSignOut() {
  cacheClear();
  if (auth) {
    await signOut(auth);
  }
  location.replace("./index.html");
}

/**
 * Watches auth state with route enforcement.
 * @param {{
 *   mode: 'index' | 'student' | 'admin',
 *   onReady?: (ctx: { user: any, profile: any, isAdmin: boolean }) => void | Promise<void>,
 *   onSignedOut?: () => void,
 *   onUnverified?: (user: any) => void,
 *   onConfigMissing?: (msg: string) => void,
 *   onRedirectError?: (msg: string) => void,
 * }} opts
 */
export function watchAuth({
  mode,
  deferRelease = false,
  onReady,
  onSignedOut,
  onUnverified,
  onConfigMissing,
  onRedirectError,
}) {
  installErrorBoundary();

  if (!isFirebaseConfigured || !auth) {
    const msg = configErrorMessage || "Firebase is not configured.";
    if (onConfigMissing) {
      onConfigMissing(msg);
      releaseAuthGate();
    } else {
      showFatalBanner(msg);
    }
    return () => {};
  }

  // Handle Google signInWithRedirect return on GitHub Pages (only needed on index landing)
  if (mode === "index") {
    getRedirectResult(auth).catch((err) => {
      if (onRedirectError) onRedirectError(formatError(err));
    });
  }

  let activeRun = 0;
  return onAuthStateChanged(auth, async (user) => {
    const runId = ++activeRun;
    if (!user) {
      if (mode === "index") {
        if (onSignedOut) onSignedOut();
        releaseAuthGate();
      } else {
        location.replace("./index.html");
      }
      return;
    }

    // Only force a network reload when the cached token is still unverified.
    if (!user.emailVerified) {
      try {
        await reload(user);
      } catch {
        // Offline or transient failure: continue with cached token state
      }
      if (runId !== activeRun) return;
    }

    const current = auth.currentUser || user;
    if (!current.emailVerified) {
      if (mode === "index") {
        if (onUnverified) onUnverified(current);
        releaseAuthGate();
      } else {
        location.replace("./index.html#verify");
      }
      return;
    }

    const admin = isVerifiedAdmin(current);
    const params = new URLSearchParams(location.search);

    if (mode === "admin" && !admin) {
      location.replace("./index.html");
      return;
    }

    if (mode === "index" && admin && params.get("view") !== "student") {
      location.replace("./admin.html");
      return;
    }

    try {
      const profile = await syncUserProfile(current);
      if (runId !== activeRun) return;

      if (onReady) {
        const pending = onReady({
          user: current,
          profile,
          isAdmin: admin,
          release: releaseAuthGate,
        });
        if (!deferRelease) {
          releaseAuthGate();
        }
        await pending;
      }
    } catch (err) {
      if (runId !== activeRun) return;
      showFatalBanner(formatError(err));
    } finally {
      if (runId === activeRun) releaseAuthGate();
    }
  });
}

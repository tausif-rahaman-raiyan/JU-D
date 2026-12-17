/**
 * Single onAuthStateChanged source of truth and route guard for every page.
 * Keeps data-auth-loading="true" until auth + redirect state resolve to prevent FOUC.
 */
import {
  getIdTokenResult,
  getRedirectResult,
  onAuthStateChanged,
  reload,
  signOut,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import "./branding.js";
import { ADMIN_EMAIL, auth, configErrorMessage, isFirebaseConfigured } from "./firebase-init.js";
import { getCachedUserProfile, syncUserProfile } from "./db.js";
import { clearGitHubSession } from "./github.js";
import { cacheClear, clearAuthHint, getAuthHint, setAuthHint } from "./state.js";
import { el, formatError } from "./utils.js";

const AUTH_TIMEOUT_MS = 12000;

/** @param {import('firebase/auth').User|null} user */
export function isVerifiedAdmin(user) {
  return Boolean(
    user &&
      typeof user.email === "string" &&
      user.email.toLowerCase() === ADMIN_EMAIL &&
      user.emailVerified === true
  );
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
      el(
        "div",
        { class: "row", style: { gap: "8px" } },
        el("button", {
          type: "button",
          class: "btn btn-secondary btn-sm",
          text: "Reload",
          onClick: () => location.reload(),
        }),
        el("a", { href: "./index.html", class: "btn btn-ghost btn-sm", text: "Home" })
      )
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
  clearGitHubSession();
  clearAuthHint();
  cacheClear();
  if (auth) {
    await signOut(auth);
  }
  location.replace("./index.html");
}

/**
 * Watches auth state with route enforcement.
 * - Non-admin pages may paint immediately using the tab-scoped session hint (onHint)
 *   while real Firebase Auth silently confirms the session in the background.
 * - Admin mode NEVER uses the hint and always waits for real Firebase Auth verification
 *   (without blocking on a Firestore profile fetch).
 * @param {{
 *   mode: 'index' | 'student' | 'admin',
 *   deferRelease?: boolean,
 *   onHint?: (hint: { uid: string, email: string, displayName: string, photoURL: string|null, isAdmin: boolean }) => void,
 *   onReady?: (ctx: { user: any, profile: any, profilePromise: Promise<any>, isAdmin: boolean, release: () => void }) => void | Promise<void>,
 *   onSignedOut?: () => void,
 *   onUnverified?: (user: any) => void,
 *   onConfigMissing?: (msg: string) => void,
 *   onRedirectError?: (msg: string) => void,
 * }} opts
 */
export function watchAuth({
  mode,
  deferRelease = false,
  onHint,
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

  // Paint non-admin shell immediately from the verified tab hint while real auth resolves.
  if (mode !== "admin" && onHint) {
    const hint = getAuthHint();
    const initialParams = new URLSearchParams(location.search);
    const allowIndexHint = mode !== "index" || !hint?.isAdmin || initialParams.get("view") === "student";
    if (hint && allowIndexHint) {
      try {
        onHint(hint);
      } catch (err) {
        console.warn("Auth hint render skipped:", err);
      }
      if (!deferRelease) {
        releaseAuthGate();
      }
    }
  }

  // Handle Google signInWithRedirect return on GitHub Pages (only needed on index landing)
  if (mode === "index") {
    getRedirectResult(auth).catch((err) => {
      if (onRedirectError) onRedirectError(formatError(err));
    });
  }

  let authResolved = false;
  const timeoutId = setTimeout(() => {
    if (!authResolved && document.documentElement.getAttribute("data-auth-loading") === "true") {
      showFatalBanner(
        mode === "admin"
          ? "Administrator verification is taking longer than expected. Check your connection or browser storage settings and reload."
          : "Authentication is taking longer than expected. Check your connection or browser storage settings and reload."
      );
    }
  }, AUTH_TIMEOUT_MS);

  let activeRun = 0;
  const unsub = onAuthStateChanged(auth, async (user) => {
    authResolved = true;
    clearTimeout(timeoutId);
    const runId = ++activeRun;

    if (!user) {
      clearAuthHint();
      cacheClear();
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
      clearAuthHint();
      if (mode === "index") {
        if (onUnverified) onUnverified(current);
        releaseAuthGate();
      } else {
        location.replace("./index.html#verify");
      }
      return;
    }

    // Ensure the cached JWT carries email_verified: true before any Firestore query runs.
    // Reads the cached token locally (~0ms) when already verified; refreshes only if stale.
    const tokenResult = await getIdTokenResult(current).catch(() => null);
    if (runId !== activeRun) return;
    if (
      tokenResult &&
      (tokenResult.claims?.email_verified !== true || typeof tokenResult.claims?.email !== "string")
    ) {
      try {
        await current.getIdToken(true);
      } catch {
        // Offline or transient failure; db.js handles retry / surfaces structured error
      }
      if (runId !== activeRun) return;
    }

    const admin = isVerifiedAdmin(current);
    setAuthHint(current, admin);
    const params = new URLSearchParams(location.search);

    if (mode === "admin" && !admin) {
      location.replace("./index.html");
      return;
    }

    if (mode === "index" && admin && params.get("view") !== "student") {
      location.replace("./admin.html");
      return;
    }

    // Never block page reveal or admin verification on a Firestore profile round trip.
    const rawCached = getCachedUserProfile(current.uid);
    const cachedProfile =
      rawCached &&
      typeof rawCached.email === "string" &&
      typeof current.email === "string" &&
      rawCached.email.toLowerCase() === current.email.toLowerCase()
        ? rawCached
        : null;
    const profilePromise = syncUserProfile(current).catch((err) => {
      console.warn("Background profile sync failed:", err);
      return cachedProfile;
    });

    try {
      if (onReady) {
        const pending = onReady({
          user: current,
          profile: cachedProfile,
          profilePromise,
          isAdmin: admin,
          release: releaseAuthGate,
        });
        if (!deferRelease) {
          releaseAuthGate();
        }
        await pending;
      } else if (!deferRelease) {
        releaseAuthGate();
      }
    } catch (err) {
      if (runId !== activeRun) return;
      showFatalBanner(formatError(err));
    } finally {
      if (runId === activeRun) releaseAuthGate();
    }
  });

  return () => {
    clearTimeout(timeoutId);
    unsub();
  };
}

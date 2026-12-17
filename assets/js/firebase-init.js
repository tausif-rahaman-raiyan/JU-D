/**
 * Firebase Web SDK v10 modular bootstrap (CDN ESM, zero build step).
 * Dynamically loads ./firebase-config.js so a missing deploy config never yields a blank page.
 */
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

export const ADMIN_EMAIL = "tausifrahamanraiyan6565@gmail.com";

let loadedConfig = null;
let configLoadError = null;

try {
  const mod = await import("./firebase-config.js");
  loadedConfig = mod?.firebaseConfig ?? null;
} catch (err) {
  configLoadError = err instanceof Error ? err.message : String(err);
}

export const firebaseConfig = loadedConfig;
export const isFirebaseConfigured = Boolean(
  firebaseConfig &&
    typeof firebaseConfig.apiKey === "string" &&
    firebaseConfig.apiKey.trim() &&
    firebaseConfig.apiKey !== "YOUR_API_KEY" &&
    typeof firebaseConfig.projectId === "string" &&
    firebaseConfig.projectId.trim() &&
    firebaseConfig.projectId !== "YOUR_PROJECT" &&
    firebaseConfig.projectId !== "remixed-project-id"
);

export const configErrorMessage = isFirebaseConfigured
  ? null
  : configLoadError
    ? "Firebase configuration file (assets/js/firebase-config.js) could not be loaded. Deploy via GitHub Actions with all 7 FIREBASE_* secrets, or copy firebase-config.example.js for local use."
    : "Firebase is not configured yet. Provide the 7 FIREBASE_* secrets (or firebase-applet-config.json) and reload the page.";

let app = null;
let auth = null;
let db = null;
let analyticsPromise = null;

if (isFirebaseConfigured) {
  try {
    app = initializeApp(firebaseConfig);
    auth = getAuth(app);
    const databaseId =
      typeof firebaseConfig.firestoreDatabaseId === "string" && firebaseConfig.firestoreDatabaseId.trim()
        ? firebaseConfig.firestoreDatabaseId.trim()
        : "";
    const settings = {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
      }),
    };
    try {
      db = databaseId
        ? initializeFirestore(app, settings, databaseId)
        : initializeFirestore(app, settings);
    } catch {
      db = databaseId ? getFirestore(app, databaseId) : getFirestore(app);
    }
  } catch (err) {
    console.error("Failed to initialize Firebase:", err);
  }
}

export const OperationType = Object.freeze({
  CREATE: "create",
  UPDATE: "update",
  DELETE: "delete",
  LIST: "list",
  GET: "get",
  WRITE: "write",
});

/**
 * Logs structured Firestore error diagnostics and throws a JSON-serialized Error.
 * @param {unknown} error
 * @param {string} operationType
 * @param {string|null} path
 */
export function handleFirestoreError(error, operationType, path) {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid,
      email: auth?.currentUser?.email,
      emailVerified: auth?.currentUser?.emailVerified,
      isAnonymous: auth?.currentUser?.isAnonymous,
      tenantId: auth?.currentUser?.tenantId,
      providerInfo:
        auth?.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error("Firestore Error: ", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    if (sessionStorage.getItem("jud_conn_checked") === "1") return;
    sessionStorage.setItem("jud_conn_checked", "1");
  } catch {
    // ignore storage errors
  }
  try {
    await getDocFromServer(doc(db, "test", "connection"));
  } catch (error) {
    if (error instanceof Error && error.message.includes("the client is offline")) {
      console.error("Please check your Firebase configuration.");
    }
  }
}

/**
 * Lazily initializes Firebase Analytics only when a measurementId is configured and supported.
 */
export function initAnalyticsLazy() {
  if (analyticsPromise || !app || !firebaseConfig?.measurementId || typeof window === "undefined") {
    return analyticsPromise || Promise.resolve(null);
  }
  analyticsPromise = import("https://www.gstatic.com/firebasejs/10.14.1/firebase-analytics.js")
    .then(async ({ isSupported, getAnalytics }) => {
      const ok = await isSupported();
      return ok ? getAnalytics(app) : null;
    })
    .catch(() => null);
  return analyticsPromise;
}

if (isFirebaseConfigured && db && typeof window !== "undefined") {
  const runDeferred = () => {
    testConnection();
    initAnalyticsLazy();
  };
  if ("requestIdleCallback" in window) {
    window.requestIdleCallback(runDeferred, { timeout: 2500 });
  } else {
    setTimeout(runDeferred, 1200);
  }
}

export { app, auth, db };
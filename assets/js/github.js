/**
 * GitHub repository sync client for exam question JSON files (data/exams/<id>.json).
 *
 * Dual-mode architecture (no API-key input box in the UI):
 *  - "server" mode (AI Studio / Node / Cloud Run): calls ./api/github/* authenticated
 *    with the verified admin's Firebase ID token (Bearer header). The server holds
 *    GITHUB_TOKEN in process.env and strips answers/explanations before committing.
 *  - "static" mode (GitHub Pages): uses Firebase Auth's GithubAuthProvider popup
 *    (narrow public_repo scope) and stores the returned OAuth access token strictly
 *    in module-scoped memory (never localStorage, sessionStorage, cookies, or window).
 *
 * Every commit message ends with "[skip ci]" (paired with deploy.yml paths-ignore)
 * so question uploads, edits, and deletes never trigger GitHub Actions deployments.
 */
import {
  GithubAuthProvider,
  linkWithPopup,
  reauthenticateWithPopup,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  LIMITS,
  isValidDocId,
  sanitizeCommitSha,
  sanitizeHttpUrl,
} from "./utils.js";

const DEFAULT_OWNER = "tausif-rahaman-raiyan";
const DEFAULT_REPO = "JU-D";
const DEFAULT_BRANCH = "main";
const GITHUB_API_BASE = "https://api.github.com";
const OWNER_REPO_SEG_RE = /^[a-zA-Z0-9_.\-]{1,100}$/;
const BRANCH_RE = /^[a-zA-Z0-9_.\-\/]{1,128}$/;

function isSafeSegment(seg) {
  return typeof seg === "string" && OWNER_REPO_SEG_RE.test(seg) && seg !== "." && seg !== "..";
}

function isSafeBranch(branch) {
  return (
    typeof branch === "string" &&
    BRANCH_RE.test(branch) &&
    !branch.includes("..") &&
    !branch.startsWith("/") &&
    !branch.endsWith("/") &&
    !branch.includes("//")
  );
}

function detectInitialRepoConfig() {
  if (typeof window !== "undefined" && window.location) {
    const host = (window.location.hostname || "").toLowerCase();
    if (host.endsWith(".github.io")) {
      const owner = host.slice(0, -".github.io".length);
      const firstSeg = (window.location.pathname || "").split("/").filter(Boolean)[0] || "";
      if (isSafeSegment(owner) && isSafeSegment(firstSeg)) {
        return { owner, repo: firstSeg, branch: DEFAULT_BRANCH };
      }
      if (isSafeSegment(owner)) {
        return { owner, repo: `${owner}.github.io`, branch: DEFAULT_BRANCH };
      }
    }
  }
  return { owner: DEFAULT_OWNER, repo: DEFAULT_REPO, branch: DEFAULT_BRANCH };
}

const initial = detectInitialRepoConfig();

/** Tab-session GitHub OAuth token for static GitHub Pages mode. It is cleared on logout/disconnect. */
const GITHUB_SESSION_TOKEN_KEY = "jud_github_oauth_token";
let oauthAccessToken = (() => {
  try {
    return sessionStorage.getItem(GITHUB_SESSION_TOKEN_KEY) || "";
  } catch {
    return "";
  }
})();

const ghState = {
  /** @type {'unknown' | 'server' | 'static'} */
  mode: "unknown",
  configured: false,
  probing: false,
  owner: initial.owner,
  repo: initial.repo,
  branch: initial.branch,
  configError: null,
};

/** @type {Set<(s: ReturnType<typeof getGitHubState>) => void>} */
const listeners = new Set();
/** @type {Promise<ReturnType<typeof getGitHubState>> | null} */
let probeInFlight = null;

function emit() {
  const snap = getGitHubState();
  for (const fn of listeners) {
    try {
      fn(snap);
    } catch {
      // ignore subscriber errors
    }
  }
}

/** Returns the active { owner, repo, branch } used to read/write data/exams/*.json. */
export function getGitHubRepoConfig() {
  return {
    owner: ghState.owner,
    repo: ghState.repo,
    branch: ghState.branch,
  };
}

/** Returns a safe immutable snapshot of the current GitHub sync state (never exposes tokens). */
export function getGitHubState() {
  return {
    mode: ghState.mode,
    configured: ghState.configured,
    probing: ghState.probing,
    owner: ghState.owner,
    repo: ghState.repo,
    branch: ghState.branch,
    repoFull: `${ghState.owner}/${ghState.repo}`,
    configError: ghState.configError,
    ready: (ghState.mode === "server" && ghState.configured) || (ghState.mode === "static" && Boolean(oauthAccessToken)),
  };
}

/** True when automatic upload/edit/delete to GitHub is currently available. */
export function isGitHubReady() {
  return getGitHubState().ready;
}

/** Subscribes to GitHub sync state updates. Returns an unsubscribe function. */
export function onGitHubStateChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Clears the in-memory OAuth token (called on Disconnect and on sign-out). */
export function clearGitHubSession() {
  oauthAccessToken = "";
  try {
    sessionStorage.removeItem(GITHUB_SESSION_TOKEN_KEY);
  } catch {
    // Ignore unavailable browser storage.
  }
  if (ghState.mode === "static") {
    ghState.configured = false;
  }
  emit();
}

/** Disconnects the current browser session's GitHub OAuth token. */
export function disconnectGitHub() {
  clearGitHubSession();
}

function encodeUtf8Base64(text) {
  const bytes = new TextEncoder().encode(text);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function decodeUtf8Base64(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

/** Re-projects a payload strictly to public fields before uploading in static mode. */
function projectPublicPayload(examId, raw) {
  const exam = raw?.exam && typeof raw.exam === "object" ? raw.exam : {};
  const list = Array.isArray(raw?.questions) ? raw.questions : [];
  return {
    exam: {
      id: examId,
      title: String(exam.title || "").trim().slice(0, LIMITS.MAX_TITLE),
      description: String(exam.description || "").trim().slice(0, LIMITS.MAX_DESC),
      subject: String(exam.subject || "").trim().slice(0, LIMITS.MAX_SUBJECT),
      durationMinutes: Number(exam.durationMinutes || LIMITS.DEFAULT_DURATION_MIN),
      totalQuestions: list.length,
      marksPerQuestion: Number(exam.marksPerQuestion || 0),
      negativeMarking: Number(exam.negativeMarking || 0),
      shuffleQuestions: Boolean(exam.shuffleQuestions),
      shuffleOptions: Boolean(exam.shuffleOptions),
      instructions: Array.isArray(exam.instructions)
        ? exam.instructions
            .slice(0, LIMITS.MAX_INSTRUCTIONS)
            .map((s) => String(s).trim().slice(0, LIMITS.MAX_INSTRUCTION_LEN))
            .filter(Boolean)
        : [],
    },
    questions: list.map((q, idx) => ({
      id: String(q?.id ?? `q${idx + 1}`).trim(),
      question: String(q?.question || "").trim().slice(0, LIMITS.MAX_QUESTION),
      subject: String(q?.subject || exam.subject || "").trim().slice(0, LIMITS.MAX_SUBJECT),
      options: {
        A: String(q?.options?.A || "").trim().slice(0, LIMITS.MAX_OPTION),
        B: String(q?.options?.B || "").trim().slice(0, LIMITS.MAX_OPTION),
        C: String(q?.options?.C || "").trim().slice(0, LIMITS.MAX_OPTION),
        D: String(q?.options?.D || "").trim().slice(0, LIMITS.MAX_OPTION),
      },
      image: sanitizeHttpUrl(q?.image) || null,
      order: idx,
    })),
  };
}

async function getBearerToken(user, forceRefresh = false) {
  if (!user || typeof user.getIdToken !== "function") {
    throw new Error("Please sign in as the verified administrator first.");
  }
  return user.getIdToken(forceRefresh);
}

async function serverApiFetch(path, user, { method = "GET", body } = {}, allowRetry = true) {
  const token = await getBearerToken(user, false);
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${token}`,
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json; charset=utf-8";
  }
  let resp = await fetch(`./api/github${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: "no-store",
  });
  if (resp.status === 401 && allowRetry) {
    const fresh = await getBearerToken(user, true);
    resp = await fetch(`./api/github${path}`, {
      method,
      headers: { ...headers, Authorization: `Bearer ${fresh}` },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
  }
  return resp;
}

/**
 * Probes whether the Express server proxy (/api/github/status) is present.
 * Falls back cleanly to "static" mode on GitHub Pages.
 * @param {any} user Firebase Auth user
 * @param {boolean} [force=false]
 */
export async function probeGitHubStatus(user, force = false) {
  if (!force && probeInFlight) return probeInFlight;
  if (!force && ghState.mode !== "unknown" && !ghState.configError) {
    return getGitHubState();
  }
  ghState.probing = true;
  emit();

  probeInFlight = (async () => {
    try {
      const resp = await serverApiFetch("/status", user);
      const ct = (resp.headers.get("content-type") || "").toLowerCase();
      if (resp.ok && ct.includes("application/json")) {
        const data = await resp.json();
        if (data && data.available === true) {
          ghState.mode = "server";
          ghState.configured = Boolean(data.configured);
          ghState.configError = typeof data.configError === "string" ? data.configError : null;
          if (isSafeSegment(data.owner)) ghState.owner = data.owner;
          if (isSafeSegment(data.repoName)) ghState.repo = data.repoName;
          if (isSafeBranch(data.branch)) ghState.branch = data.branch;
          return getGitHubState();
        }
      }
      if (resp.status === 404 || resp.status === 405 || !ct.includes("application/json")) {
        ghState.mode = "static";
        ghState.configured = Boolean(oauthAccessToken);
        ghState.configError = null;
        return getGitHubState();
      }
      let msg = `Could not check server GitHub status (HTTP ${resp.status}).`;
      try {
        const errData = await resp.json();
        if (typeof errData?.error === "string") msg = errData.error;
      } catch {
        // ignore
      }
      ghState.mode = "server";
      ghState.configured = false;
      ghState.configError = msg;
      return getGitHubState();
    } catch {
      const isGhPages =
        typeof window !== "undefined" &&
        (window.location?.hostname || "").toLowerCase().endsWith(".github.io");
      ghState.mode = isGhPages ? "static" : "unknown";
      ghState.configured = isGhPages ? Boolean(oauthAccessToken) : false;
      ghState.configError = isGhPages ? null : "Could not reach the server to check GitHub sync status.";
      return getGitHubState();
    } finally {
      ghState.probing = false;
      probeInFlight = null;
      emit();
    }
  })();

  return probeInFlight;
}

/**
 * Connects GitHub in static GitHub Pages mode using Firebase Auth's GithubAuthProvider.
 * Stores the OAuth access token strictly in JS memory for this tab session.
 * @param {any} user Firebase Auth user
 */
export async function connectGitHubWithFirebase(user) {
  if (!user) {
    throw new Error("Sign in as the verified administrator before connecting GitHub.");
  }
  const provider = new GithubAuthProvider();
  provider.addScope("public_repo");

  const alreadyLinked = Array.isArray(user.providerData) && user.providerData.some((p) => p?.providerId === "github.com");
  let result;
  try {
    result = alreadyLinked
      ? await reauthenticateWithPopup(user, provider)
      : await linkWithPopup(user, provider);
  } catch (err) {
    if (err?.code === "auth/provider-already-linked") {
      result = await reauthenticateWithPopup(user, provider);
    } else if (err?.code === "auth/operation-not-allowed") {
      throw new Error(
        "GitHub sign-in is not enabled in Firebase Authentication yet. Enable GitHub under Authentication → Sign-in method (or use the server GH_TOKEN in AI Studio)."
      );
    } else if (err?.code === "auth/credential-already-in-use") {
      throw new Error(
        "This GitHub account is already linked to a different Firebase user. Sign in with that account or unlink it first."
      );
    } else if (err?.code === "auth/popup-blocked") {
      throw new Error("Your browser blocked the GitHub sign-in popup. Allow popups for this site and try again.");
    } else if (err?.code === "auth/popup-closed-by-user" || err?.code === "auth/cancelled-popup-request") {
      throw new Error("GitHub connection was canceled.");
    } else {
      throw err;
    }
  }

  const cred = GithubAuthProvider.credentialFromResult(result);
  if (!cred?.accessToken) {
    throw new Error("GitHub did not return an access token. Please try connecting again.");
  }
  oauthAccessToken = cred.accessToken;
  try {
    sessionStorage.setItem(GITHUB_SESSION_TOKEN_KEY, oauthAccessToken);
  } catch {
    throw new Error("GitHub connected, but this browser cannot retain the session. Allow session storage and reconnect.");
  }
  ghState.mode = "static";
  ghState.configured = true;
  ghState.configError = null;
  emit();
  return getGitHubState();
}

function buildDirectHeaders({ authenticated = false, accept = "application/vnd.github+json", hasBody = false } = {}) {
  const headers = { Accept: accept };
  if (authenticated && oauthAccessToken) {
    headers.Authorization = `Bearer ${oauthAccessToken}`;
    headers["X-GitHub-Api-Version"] = "2022-11-28";
  }
  if (hasBody) {
    headers["Content-Type"] = "application/json; charset=utf-8";
  }
  return headers;
}

function mapDirectGitHubError(status, fallback) {
  if (status === 401) {
    oauthAccessToken = "";
    try {
      sessionStorage.removeItem(GITHUB_SESSION_TOKEN_KEY);
    } catch {
      // Ignore unavailable browser storage.
    }
    if (ghState.mode === "static") ghState.configured = false;
    emit();
    return new Error("Your GitHub session expired. Click Connect GitHub to reconnect.");
  }
  if (status === 403) {
    return new Error("GitHub denied access (missing write permission or rate limit exceeded). Reconnect GitHub and try again.");
  }
  if (status === 404) {
    return new Error(`Repository or file not found in ${ghState.owner}/${ghState.repo} (${ghState.branch}).`);
  }
  if (status === 409) {
    return new Error("The file on GitHub changed while saving. Please try again.");
  }
  return new Error(fallback || `GitHub API returned HTTP ${status}.`);
}

async function getDirectFileSha(filePath) {
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(ghState.owner)}/${encodeURIComponent(ghState.repo)}/contents/${filePath}?ref=${encodeURIComponent(ghState.branch)}`;
  const resp = await fetch(url, {
    headers: buildDirectHeaders({ authenticated: Boolean(oauthAccessToken) }),
    cache: "no-store",
  });
  if (resp.status === 404) return null;
  if (!resp.ok) throw mapDirectGitHubError(resp.status);
  const data = await resp.json();
  return typeof data?.sha === "string" ? data.sha : null;
}

/**
 * Lists all data/exams/*.json files currently in the configured GitHub repository.
 * @param {any} [user]
 * @returns {Promise<Array<{ id: string, name: string, path: string, sha: string|null, size: number }>>}
 */
export async function listRepoExamFiles(user = null) {
  if (ghState.mode === "unknown" && user) {
    await probeGitHubStatus(user);
  }
  if (ghState.mode === "server" && user) {
    const resp = await serverApiFetch("/files", user);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data?.error || `Could not list files from GitHub (HTTP ${resp.status}).`);
    }
    return Array.isArray(data.files) ? data.files : [];
  }

  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(ghState.owner)}/${encodeURIComponent(ghState.repo)}/contents/data/exams?ref=${encodeURIComponent(ghState.branch)}`;
  const resp = await fetch(url, {
    headers: buildDirectHeaders({ authenticated: Boolean(oauthAccessToken) }),
    cache: "no-store",
  });
  if (resp.status === 404) return [];
  if (!resp.ok) throw mapDirectGitHubError(resp.status, "Could not list exam files from GitHub.");
  const items = await resp.json();
  if (!Array.isArray(items)) return [];
  return items
    .filter((item) => item && item.type === "file" && typeof item.name === "string" && item.name.endsWith(".json"))
    .map((item) => {
      const id = item.name.slice(0, -5);
      return isValidDocId(id)
        ? {
            id,
            name: item.name,
            path: `data/exams/${id}.json`,
            sha: typeof item.sha === "string" ? item.sha : null,
            size: Number.isFinite(Number(item.size)) ? Number(item.size) : 0,
          }
        : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Reads a live data/exams/<examId>.json directly from GitHub (bypassing CDN cache).
 * @param {string} examId
 * @param {any} [user]
 * @returns {Promise<{ exists: boolean, path: string, sha: string|null, payload: any }>}
 */
export async function readRepoExamFile(examId, user = null) {
  if (!isValidDocId(examId)) {
    throw new Error("Invalid exam ID.");
  }
  if (ghState.mode === "unknown" && user) {
    await probeGitHubStatus(user);
  }
  const filePath = `data/exams/${examId}.json`;

  if (ghState.mode === "server" && user) {
    const resp = await serverApiFetch(`/file?id=${encodeURIComponent(examId)}`, user);
    if (resp.status === 404) {
      return { exists: false, path: filePath, sha: null, payload: null };
    }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data?.error || `Could not read ${filePath} from GitHub (HTTP ${resp.status}).`);
    }
    return {
      exists: Boolean(data.exists),
      path: data.path || filePath,
      sha: data.sha || null,
      payload: data.payload ?? null,
    };
  }

  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(ghState.owner)}/${encodeURIComponent(ghState.repo)}/contents/${filePath}?ref=${encodeURIComponent(ghState.branch)}`;
  const resp = await fetch(url, {
    headers: buildDirectHeaders({ authenticated: Boolean(oauthAccessToken) }),
    cache: "no-store",
  });
  if (resp.status === 404) {
    return { exists: false, path: filePath, sha: null, payload: null };
  }
  if (!resp.ok) {
    throw mapDirectGitHubError(resp.status, `Could not read ${filePath} from GitHub.`);
  }
  const data = await resp.json();
  let rawText = "";
  if (data?.encoding === "base64" && typeof data.content === "string" && data.content.length > 0) {
    rawText = decodeUtf8Base64(data.content);
  } else {
    const rawResp = await fetch(url, {
      headers: buildDirectHeaders({ authenticated: Boolean(oauthAccessToken), accept: "application/vnd.github.raw+json" }),
      cache: "no-store",
    });
    if (!rawResp.ok) {
      throw mapDirectGitHubError(rawResp.status, `Could not download ${filePath} from GitHub.`);
    }
    rawText = await rawResp.text();
  }
  let payload;
  try {
    payload = JSON.parse(rawText);
  } catch {
    throw new Error(`${filePath} on GitHub is not valid JSON.`);
  }
  return {
    exists: true,
    path: filePath,
    sha: typeof data?.sha === "string" ? data.sha : null,
    payload,
  };
}

/**
 * Uploads or updates data/exams/<examId>.json on GitHub with "[skip ci]".
 * Returns the created commit SHA so students fetch the exact new file immediately.
 * @param {string} examId
 * @param {object} publicPayload
 * @param {{ isUpdate?: boolean }} [opts]
 * @param {any} [user]
 * @returns {Promise<{ ok: boolean, path: string, sha: string|null, commitSha: string|null }>}
 */
export async function uploadRepoExamFile(examId, publicPayload, opts = {}, user = null) {
  if (!isValidDocId(examId)) {
    throw new Error("Invalid exam ID.");
  }
  const cleanPayload = projectPublicPayload(examId, publicPayload);
  const filePath = `data/exams/${examId}.json`;

  if (ghState.mode === "server") {
    if (!ghState.configured) {
      throw new Error("GH_TOKEN is not configured on the server. Add GH_TOKEN in Settings → Secrets.");
    }
    const resp = await serverApiFetch("/file", user, {
      method: "PUT",
      body: { id: examId, payload: cleanPayload, isUpdate: Boolean(opts.isUpdate) },
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data?.error || `Could not upload ${filePath} to GitHub (HTTP ${resp.status}).`);
    }
    return {
      ok: true,
      path: data.path || filePath,
      sha: typeof data.sha === "string" ? data.sha : null,
      commitSha: sanitizeCommitSha(data.commitSha),
    };
  }

  if (!oauthAccessToken) {
    throw new Error("GitHub is not connected. Click Connect GitHub first.");
  }

  const contentB64 = encodeUtf8Base64(`${JSON.stringify(cleanPayload, null, 2)}\n`);
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(ghState.owner)}/${encodeURIComponent(ghState.repo)}/contents/${filePath}`;

  const attemptPut = (sha) => {
    const verb = sha || opts.isUpdate ? "update" : "add";
    return fetch(url, {
      method: "PUT",
      headers: buildDirectHeaders({ authenticated: true, hasBody: true }),
      body: JSON.stringify({
        message: `chore(exams): ${verb} ${filePath} [skip ci]`,
        content: contentB64,
        branch: ghState.branch,
        ...(sha ? { sha } : {}),
      }),
    });
  };

  let sha = await getDirectFileSha(filePath);
  let resp = await attemptPut(sha);
  if (resp.status === 409) {
    sha = await getDirectFileSha(filePath);
    resp = await attemptPut(sha);
  }
  if (!resp.ok) {
    throw mapDirectGitHubError(resp.status, `Could not upload ${filePath} to GitHub.`);
  }
  const result = await resp.json();
  return {
    ok: true,
    path: filePath,
    sha: typeof result?.content?.sha === "string" ? result.content.sha : null,
    commitSha: sanitizeCommitSha(result?.commit?.sha),
  };
}


/** Converts remote question/option image URLs into files committed in this repository. */
export async function localizeQuestionImages(examId, questions) {
  if (!Array.isArray(questions)) return [];
  if (ghState.mode !== "static" || !oauthAccessToken) {
    throw new Error("Connect GitHub from the Admin panel before saving questions that contain external images. Image files must be committed to the repository.");
  }
  const owner = ghState.owner;
  const repo = ghState.repo;
  const branch = ghState.branch;
  const rawBase = "https://raw.githubusercontent.com/" + owner + "/" + repo + "/" + encodeURIComponent(branch);
  const cache = new Map();

  async function uploadImage(url) {
    const safeUrl = sanitizeHttpUrl(url);
    if (!safeUrl) return url;
    if (safeUrl.startsWith(rawBase + "/")) return safeUrl;
    if (cache.has(safeUrl)) return cache.get(safeUrl);
    let response;
    try {
      response = await fetch(safeUrl, { mode: "cors", credentials: "omit", cache: "force-cache" });
    } catch {
      throw new Error("Cannot access image because its host blocks browser downloads (CORS): " + safeUrl);
    }
    if (!response.ok) throw new Error("Could not download image (HTTP " + response.status + "): " + safeUrl);
    const blob = await response.blob();
    const mime = (blob.type || "").toLowerCase().split(";")[0];
    const extByMime = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif" };
    const ext = extByMime[mime];
    if (!ext) throw new Error("Unsupported image type (" + (mime || "unknown") + "). Use JPG, PNG, GIF, WebP, or AVIF.");
    if (blob.size > 5 * 1024 * 1024) throw new Error("Question images must be 5 MB or smaller.");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 20);
    const path = "assets/question-images/" + examId + "/" + hash + "." + ext;
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    const content = btoa(binary);
    const fileSha = await getDirectFileSha(path);
    const putUrl = GITHUB_API_BASE + "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + "/contents/" + path;
    const put = await fetch(putUrl, {
      method: "PUT",
      headers: buildDirectHeaders({ authenticated: true, hasBody: true }),
      body: JSON.stringify({
        message: "assets(exams): add question image " + hash + " [skip ci]",
        content,
        branch,
        ...(fileSha ? { sha: fileSha } : {}),
      }),
    });
    if (!put.ok) throw mapDirectGitHubError(put.status, "Could not upload image to " + path + ".");
    const localUrl = rawBase + "/" + path;
    cache.set(safeUrl, localUrl);
    return localUrl;
  }

  async function replaceImageRefs(text) {
    let value = String(text ?? "");
    const refs = [];
    const re = /!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)|(<img\b[^>]*?src\s*=\s*["'])(https?:\/\/[^"']+)(["'][^>]*>)|(https?:\/\/[^\s<>"']+\.(?:png|jpe?g|gif|webp|avif)(?:\?[^\s<>"']*)?)/gi;
    let m;
    while ((m = re.exec(value))) refs.push({ start: m.index, end: re.lastIndex, url: m[2] || m[4] || m[6], kind: m[2] ? "md" : m[4] ? "html" : "url", alt: m[1] || "image" });
    for (const item of refs.reverse()) {
      const local = await uploadImage(item.url);
      let replacement = local;
      if (item.kind === "md") replacement = "![" + item.alt + "](" + local + ")";
      else if (item.kind === "html") replacement = value.slice(item.start, item.end).replace(item.url, local);
      value = value.slice(0, item.start) + replacement + value.slice(item.end);
    }
    return value;
  }

  const output = [];
  for (const q of questions) {
    const next = { ...q, options: { ...(q.options || {}) } };
    next.question = await replaceImageRefs(next.question);
    for (const key of ["A", "B", "C", "D"]) {
      next.options[key] = await replaceImageRefs(next.options[key]);
    }
    if (next.image) next.image = await uploadImage(next.image);
    if (Array.isArray(next.images)) {
      next.images = await Promise.all(next.images.map((url) => uploadImage(url)));
    }
    if (next.optionImages && typeof next.optionImages === "object") {
      next.optionImages = { ...next.optionImages };
      for (const key of ["A", "B", "C", "D"]) {
        const refs = Array.isArray(next.optionImages[key]) ? next.optionImages[key] : [];
        next.optionImages[key] = await Promise.all(refs.map((url) => uploadImage(url)));
      }
    }
    output.push(next);
  }
  return output;
}

/**
 * Deletes data/exams/<examId>.json from GitHub with "[skip ci]".
 * Succeeds with { deleted: false } if the file is already absent.
 * @param {string} examId
 * @param {any} [user]
 * @returns {Promise<{ ok: boolean, deleted: boolean, path: string }>}
 */
export async function deleteRepoExamFile(examId, user = null) {
  if (!isValidDocId(examId)) {
    throw new Error("Invalid exam ID.");
  }
  const filePath = `data/exams/${examId}.json`;

  if (ghState.mode === "server") {
    if (!ghState.configured) {
      throw new Error("GH_TOKEN is not configured on the server. Add GH_TOKEN in Settings → Secrets.");
    }
    const resp = await serverApiFetch(`/file?id=${encodeURIComponent(examId)}`, user, {
      method: "DELETE",
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data?.error || `Could not delete ${filePath} from GitHub (HTTP ${resp.status}).`);
    }
    return { ok: true, deleted: Boolean(data.deleted), path: filePath };
  }

  if (!oauthAccessToken) {
    throw new Error("GitHub is not connected.");
  }

  const sha = await getDirectFileSha(filePath);
  if (!sha) {
    return { ok: true, deleted: false, path: filePath };
  }
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(ghState.owner)}/${encodeURIComponent(ghState.repo)}/contents/${filePath}`;
  const resp = await fetch(url, {
    method: "DELETE",
    headers: buildDirectHeaders({ authenticated: true, hasBody: true }),
    body: JSON.stringify({
      message: `chore(exams): remove ${filePath} [skip ci]`,
      sha,
      branch: ghState.branch,
    }),
  });
  if (resp.status === 404) {
    return { ok: true, deleted: false, path: filePath };
  }
  if (!resp.ok) {
    throw mapDirectGitHubError(resp.status, `Could not delete ${filePath} from GitHub.`);
  }
  return { ok: true, deleted: true, path: filePath };
}

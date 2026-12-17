import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envPath);
  } catch (err) {
    console.warn('[server] Could not load .env file:', err.message);
  }
}

const app = express();
const PORT = 3000;

const ADMIN_EMAIL = 'tausifrahamanraiyan6565@gmail.com';
const GOOGLE_CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const GITHUB_API_BASE = 'https://api.github.com';
const DEFAULT_GITHUB_REPO = 'tausif-rahaman-raiyan/JU-D';
const DEFAULT_GITHUB_BRANCH = 'main';
const DOC_ID_RE = /^[a-zA-Z0-9_\-]{1,128}$/;
const B64URL_RE = /^[A-Za-z0-9_\-]+$/;
const REPO_RE = /^[a-zA-Z0-9_.\-]+\/[a-zA-Z0-9_.\-]+$/;
const BRANCH_RE = /^[a-zA-Z0-9_.\-\/]{1,128}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_SUBJECTS = new Set(['Botany', 'Zoology', 'Chem 1st', 'Chem 2nd', 'IQ', 'Bengali', 'English']);
const OPTION_KEYS = ['A', 'B', 'C', 'D'];
const CERTS_REFRESH_COOLDOWN_MS = 30 * 1000;

let cachedCerts = null;
let cachedCertsExpiresAt = 0;
let lastCertsFetchAt = 0;

function loadFirebaseConfig() {
  // Prefer explicit FIREBASE_* environment variables when provided.
  const envConfig = {
    apiKey: (process.env.FIREBASE_API_KEY || '').trim(),
    authDomain: (process.env.FIREBASE_AUTH_DOMAIN || '').trim(),
    projectId: (process.env.FIREBASE_PROJECT_ID || '').trim(),
    storageBucket: (process.env.FIREBASE_STORAGE_BUCKET || '').trim(),
    messagingSenderId: (process.env.FIREBASE_MESSAGING_SENDER_ID || '').trim(),
    appId: (process.env.FIREBASE_APP_ID || '').trim(),
  };
  if (process.env.FIREBASE_MEASUREMENT_ID) {
    envConfig.measurementId = process.env.FIREBASE_MEASUREMENT_ID.trim();
  }
  if (process.env.FIREBASE_DATABASE_ID) {
    envConfig.firestoreDatabaseId = process.env.FIREBASE_DATABASE_ID.trim();
  }
  if (envConfig.apiKey && envConfig.projectId) {
    return envConfig;
  }

  // Fallback to AI Studio's provisioned Firebase config for live preview.
  const appletConfigPath = path.join(__dirname, 'firebase-applet-config.json');
  if (fs.existsSync(appletConfigPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(appletConfigPath, 'utf8'));
      if (raw && raw.apiKey && raw.projectId && raw.projectId !== 'remixed-project-id') {
        return {
          apiKey: raw.apiKey,
          authDomain: raw.authDomain,
          projectId: raw.projectId,
          storageBucket: raw.storageBucket,
          messagingSenderId: raw.messagingSenderId,
          appId: raw.appId,
          ...(raw.measurementId ? { measurementId: raw.measurementId } : {}),
          ...(raw.firestoreDatabaseId ? { firestoreDatabaseId: raw.firestoreDatabaseId } : {}),
        };
      }
    } catch (err) {
      console.warn('[server] Failed to parse firebase-applet-config.json:', err.message);
    }
  }

  return null;
}

async function getGoogleCerts(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedCerts && now < cachedCertsExpiresAt) {
    return cachedCerts;
  }
  if (forceRefresh && cachedCerts && now - lastCertsFetchAt < CERTS_REFRESH_COOLDOWN_MS) {
    return cachedCerts;
  }
  lastCertsFetchAt = now;
  const resp = await fetch(GOOGLE_CERTS_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!resp.ok) {
    throw new Error(`Unable to fetch Google token verification certificates (HTTP ${resp.status}).`);
  }
  const certs = await resp.json();
  if (!certs || typeof certs !== 'object' || Array.isArray(certs)) {
    throw new Error('Invalid Google token verification certificate response.');
  }
  const cc = resp.headers.get('cache-control') || '';
  const maxAgeMatch = /max-age=(\d+)/i.exec(cc);
  const maxAgeSec = maxAgeMatch ? Math.min(86400, Math.max(60, Number(maxAgeMatch[1]))) : 3600;
  cachedCerts = certs;
  cachedCertsExpiresAt = now + maxAgeSec * 1000;
  return cachedCerts;
}

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function parseBase64UrlJson(segment) {
  if (typeof segment !== 'string' || !segment || !B64URL_RE.test(segment)) {
    throw makeHttpError(401, 'Invalid authentication token format.');
  }
  try {
    const parsed = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw makeHttpError(401, 'Invalid authentication token payload.');
    }
    return parsed;
  } catch (err) {
    if (err?.status) throw err;
    throw makeHttpError(401, 'Could not decode authentication token.');
  }
}

async function verifyFirebaseAdminToken(token, projectId) {
  if (typeof token !== 'string' || token.length < 40 || token.length > 16384) {
    throw makeHttpError(401, 'Invalid authentication token.');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw makeHttpError(401, 'Malformed authentication token.');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  if (!sigB64 || !B64URL_RE.test(sigB64)) {
    throw makeHttpError(401, 'Malformed authentication token signature.');
  }
  const header = parseBase64UrlJson(headerB64);
  const payload = parseBase64UrlJson(payloadB64);

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid.length < 1 || header.kid.length > 128) {
    throw makeHttpError(401, 'Unsupported authentication token header.');
  }

  let certs;
  try {
    certs = await getGoogleCerts(false);
    if (!Object.prototype.hasOwnProperty.call(certs, header.kid)) {
      certs = await getGoogleCerts(true);
    }
  } catch {
    throw makeHttpError(503, 'Could not verify authentication token right now. Please try again.');
  }

  const certPem = Object.prototype.hasOwnProperty.call(certs, header.kid) ? certs[header.kid] : null;
  if (typeof certPem !== 'string') {
    throw makeHttpError(401, 'Unknown authentication signing key.');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const sigBuf = Buffer.from(sigB64, 'base64url');
  if (!verifier.verify(certPem, sigBuf)) {
    throw makeHttpError(401, 'Authentication token signature verification failed.');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const expectedIss = `https://securetoken.google.com/${projectId}`;
  if (
    typeof payload.exp !== 'number' ||
    payload.exp <= nowSec ||
    typeof payload.iat !== 'number' ||
    payload.iat > nowSec + 300 ||
    typeof payload.auth_time !== 'number' ||
    payload.auth_time > nowSec + 300 ||
    payload.aud !== projectId ||
    payload.iss !== expectedIss ||
    typeof payload.sub !== 'string' ||
    payload.sub.length < 1 ||
    payload.sub.length > 128
  ) {
    throw makeHttpError(401, 'Authentication token is expired or invalid for this project.');
  }

  if (
    payload.email_verified !== true ||
    typeof payload.email !== 'string' ||
    payload.email.toLowerCase() !== ADMIN_EMAIL
  ) {
    throw makeHttpError(403, 'Administrator access is required.');
  }

  return { uid: payload.sub, email: payload.email.toLowerCase() };
}

async function requireVerifiedAdmin(req, res, next) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const authHeader = req.get('authorization') || '';
  const match = /^Bearer\s+([^\s]+)$/i.exec(authHeader);
  if (!match) {
    return res.status(401).json({ error: 'Missing Authorization Bearer token.' });
  }
  const fbConfig = loadFirebaseConfig();
  if (!fbConfig?.projectId) {
    return res.status(500).json({ error: 'Firebase project is not configured on the server.' });
  }
  try {
    req.adminUser = await verifyFirebaseAdminToken(match[1], fbConfig.projectId);
    return next();
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 401;
    return res.status(status).json({ error: err?.message || 'Unauthorized.' });
  }
}

function getGitHubConfig() {
  const token = (
    process.env.GIT_TOKEN ||
    process.env.GH_TOKEN ||
    process.env.GH_PAT ||
    process.env.REPO_SYNC_TOKEN ||
    process.env.GIT_PAT ||
    process.env.GH_ACCESS_TOKEN ||
    process.env.GITHUB_TOKEN ||
    ''
  ).trim();
  const repoFull = (
    process.env.GH_REPO ||
    process.env.REPO_NAME ||
    process.env.GITHUB_REPO ||
    DEFAULT_GITHUB_REPO
  ).trim();
  const branch = (
    process.env.GH_BRANCH ||
    process.env.REPO_BRANCH ||
    process.env.GITHUB_BRANCH ||
    DEFAULT_GITHUB_BRANCH
  ).trim();

  if (!REPO_RE.test(repoFull)) {
    return { token: '', owner: '', repo: '', branch: '', repoFull: '', error: 'Repository name must be formatted as owner/repo (e.g. tausif-rahaman-raiyan/JU-D).' };
  }
  const [owner, repo] = repoFull.split('/');
  if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    return { token: '', owner: '', repo: '', branch: '', repoFull: '', error: 'Repository name contains invalid path segments.' };
  }
  if (!BRANCH_RE.test(branch) || branch.includes('..') || branch.startsWith('/') || branch.endsWith('/') || branch.includes('//')) {
    return { token: '', owner: '', repo: '', branch: '', repoFull: '', error: 'Branch name contains invalid characters.' };
  }
  return { token, owner, repo, branch, repoFull: `${owner}/${repo}`, error: null };
}

function sanitizeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'https:' || u.protocol === 'http:') {
      const normalized = u.toString();
      if (normalized.length >= 8 && normalized.length <= 500) return normalized;
    }
  } catch {
    return null;
  }
  return null;
}

function isValidExamId(id) {
  return typeof id === 'string' && DOC_ID_RE.test(id) && !FORBIDDEN_KEYS.has(id);
}

/**
 * Re-projects a question-bank payload to strictly public fields,
 * guaranteeing answers and explanations are never written to the public repo.
 */
function sanitizePublicRepoPayload(examId, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw makeHttpError(400, 'Payload must be a JSON object.');
  }
  const rawExam = raw.exam && typeof raw.exam === 'object' && !Array.isArray(raw.exam) ? raw.exam : {};
  if (!Array.isArray(raw.questions) || raw.questions.length < 1 || raw.questions.length > 500) {
    throw makeHttpError(400, 'Payload must include between 1 and 500 questions.');
  }
  const title = typeof rawExam.title === 'string' ? rawExam.title.trim().slice(0, 200) : '';
  if (!title) {
    throw makeHttpError(400, 'Exam title is required.');
  }
  const subject = typeof rawExam.subject === 'string' && ALLOWED_SUBJECTS.has(rawExam.subject) ? rawExam.subject : '';
  if (!subject) {
    throw makeHttpError(400, 'Exam subject is invalid.');
  }
  const durationMinutes = Number(rawExam.durationMinutes);
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 600) {
    throw makeHttpError(400, 'Exam duration must be an integer between 1 and 600 minutes.');
  }
  const marksPerQuestion = Number(rawExam.marksPerQuestion);
  if (!Number.isFinite(marksPerQuestion) || marksPerQuestion <= 0 || marksPerQuestion > 100) {
    throw makeHttpError(400, 'Marks per question must be between 0.001 and 100.');
  }
  const negativeMarking = Number(rawExam.negativeMarking ?? 0);
  if (!Number.isFinite(negativeMarking) || negativeMarking < 0 || negativeMarking > 100) {
    throw makeHttpError(400, 'Negative marking must be between 0 and 100.');
  }
  const instructions = Array.isArray(rawExam.instructions)
    ? rawExam.instructions
        .slice(0, 20)
        .map((s) => (typeof s === 'string' ? s.trim().slice(0, 400) : ''))
        .filter(Boolean)
    : [];

  const seenIds = new Set();
  const questions = raw.questions.map((q, idx) => {
    if (!q || typeof q !== 'object' || Array.isArray(q)) {
      throw makeHttpError(400, `Question ${idx + 1} is invalid.`);
    }
    const qid = q.id !== undefined && q.id !== null ? String(q.id).trim() : '';
    if (!qid || !DOC_ID_RE.test(qid) || FORBIDDEN_KEYS.has(qid)) {
      throw makeHttpError(400, `Question ${idx + 1} has an invalid ID.`);
    }
    if (seenIds.has(qid)) {
      throw makeHttpError(400, `Duplicate question ID "${qid}".`);
    }
    seenIds.add(qid);
    const stem = typeof q.question === 'string' ? q.question.trim().slice(0, 4000) : '';
    if (!stem) {
      throw makeHttpError(400, `Question ${idx + 1} text is required.`);
    }
    const options = {};
    for (const key of OPTION_KEYS) {
      const val = typeof q.options?.[key] === 'string' ? q.options[key].trim().slice(0, 1000) : '';
      if (!val) {
        throw makeHttpError(400, `Question ${idx + 1} option ${key} is required.`);
      }
      options[key] = val;
    }
    const qSubj =
      typeof q.subject === 'string' && q.subject.trim()
        ? q.subject.trim().slice(0, 80)
        : subject;
    return {
      id: qid,
      question: stem,
      subject: qSubj,
      options,
      image: sanitizeHttpUrl(q.image) || null,
      order: idx,
    };
  });

  return {
    exam: {
      id: examId,
      title,
      description: typeof rawExam.description === 'string' ? rawExam.description.trim().slice(0, 1000) : '',
      subject,
      durationMinutes,
      totalQuestions: questions.length,
      marksPerQuestion,
      negativeMarking,
      shuffleQuestions: Boolean(rawExam.shuffleQuestions),
      shuffleOptions: Boolean(rawExam.shuffleOptions),
      instructions,
    },
    questions,
  };
}

async function githubFetch(apiPath, cfg, { method = 'GET', body, accept = 'application/vnd.github+json' } = {}) {
  const headers = {
    Accept: accept,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ju-d-exam-portal',
  };
  if (cfg.token) {
    headers.Authorization = `Bearer ${cfg.token}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
  }
  return fetch(`${GITHUB_API_BASE}${apiPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
}

function mapGitHubFailure(status, fallbackMsg) {
  if (status === 401 || status === 403) {
    return makeHttpError(
      502,
      'GitHub rejected the configured token (GIT_TOKEN / GH_TOKEN). Verify the token is valid and has "Contents: Read and write" permission on this repository.'
    );
  }
  if (status === 404) {
    return makeHttpError(
      404,
      'Repository, branch, or file not found on GitHub. Check repository name, branch, and token repository access.'
    );
  }
  if (status === 409) {
    return makeHttpError(409, 'GitHub file changed concurrently. Please try saving again.');
  }
  if (status === 422) {
    return makeHttpError(422, 'GitHub rejected the commit payload (file SHA or branch mismatch). Please try again.');
  }
  return makeHttpError(502, fallbackMsg || `GitHub API returned HTTP ${status}.`);
}

async function getGitHubFileSha(cfg, filePath) {
  const apiPath = `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${filePath}?ref=${encodeURIComponent(cfg.branch)}`;
  const resp = await githubFetch(apiPath, cfg);
  if (resp.status === 404) return null;
  if (!resp.ok) throw mapGitHubFailure(resp.status);
  const data = await resp.json();
  return typeof data?.sha === 'string' ? data.sha : null;
}

// Dynamically serve Firebase web configuration (never commit real keys).
app.get('/assets/js/firebase-config.js', (_req, res, next) => {
  const config = loadFirebaseConfig();
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');

  if (config) {
    res.setHeader('Cache-Control', 'private, no-cache');
    return res.send(`export const firebaseConfig = ${JSON.stringify(config)};\n`);
  }

  res.setHeader('Cache-Control', 'no-store');
  const localConfigPath = path.join(__dirname, 'assets', 'js', 'firebase-config.js');
  if (fs.existsSync(localConfigPath)) {
    return next();
  }

  return res.send('export const firebaseConfig = null;\n');
});

const githubRouter = express.Router();
githubRouter.use(requireVerifiedAdmin);
githubRouter.use(express.json({ limit: '2mb' }));

githubRouter.get('/status', (_req, res) => {
  const cfg = getGitHubConfig();
  return res.json({
    available: true,
    configured: Boolean(cfg.token && !cfg.error),
    repo: cfg.repoFull || DEFAULT_GITHUB_REPO,
    owner: cfg.owner || DEFAULT_GITHUB_REPO.split('/')[0],
    repoName: cfg.repo || DEFAULT_GITHUB_REPO.split('/')[1],
    branch: cfg.branch || DEFAULT_GITHUB_BRANCH,
    ...(cfg.error ? { configError: cfg.error } : {}),
  });
});

githubRouter.get('/files', async (_req, res) => {
  const cfg = getGitHubConfig();
  if (cfg.error) return res.status(500).json({ error: cfg.error });
  try {
    const apiPath = `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/data/exams?ref=${encodeURIComponent(cfg.branch)}`;
    const resp = await githubFetch(apiPath, cfg);
    if (resp.status === 404) {
      return res.json({ files: [] });
    }
    if (!resp.ok) {
      const err = mapGitHubFailure(resp.status, 'Could not list exam files from GitHub.');
      return res.status(err.status).json({ error: err.message });
    }
    const items = await resp.json();
    const files = Array.isArray(items)
      ? items
          .filter((item) => item && item.type === 'file' && typeof item.name === 'string' && item.name.endsWith('.json'))
          .map((item) => {
            const id = item.name.slice(0, -5);
            return isValidExamId(id)
              ? {
                  id,
                  name: item.name,
                  path: `data/exams/${id}.json`,
                  sha: typeof item.sha === 'string' ? item.sha : null,
                  size: Number.isFinite(Number(item.size)) ? Number(item.size) : 0,
                }
              : null;
          })
          .filter(Boolean)
          .sort((a, b) => a.id.localeCompare(b.id))
      : [];
    return res.json({ files });
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 502;
    return res.status(status).json({ error: err?.message || 'Failed to reach GitHub API.' });
  }
});

githubRouter.get('/file', async (req, res) => {
  const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
  if (!isValidExamId(id)) {
    return res.status(400).json({ error: 'Invalid exam ID.' });
  }
  const cfg = getGitHubConfig();
  if (cfg.error) return res.status(500).json({ error: cfg.error });
  const filePath = `data/exams/${id}.json`;
  const apiPath = `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${filePath}?ref=${encodeURIComponent(cfg.branch)}`;
  try {
    const resp = await githubFetch(apiPath, cfg);
    if (resp.status === 404) {
      return res.status(404).json({ exists: false, path: filePath, error: 'Question file not found in GitHub repository.' });
    }
    if (!resp.ok) {
      const err = mapGitHubFailure(resp.status, 'Could not read question file from GitHub.');
      return res.status(err.status).json({ error: err.message });
    }
    const data = await resp.json();
    let rawText = '';
    if (data?.encoding === 'base64' && typeof data.content === 'string' && data.content.length > 0) {
      rawText = Buffer.from(data.content.replace(/\s+/g, ''), 'base64').toString('utf8');
    } else {
      const rawResp = await githubFetch(apiPath, cfg, { accept: 'application/vnd.github.raw+json' });
      if (!rawResp.ok) {
        const err = mapGitHubFailure(rawResp.status, 'Could not download question file content from GitHub.');
        return res.status(err.status).json({ error: err.message });
      }
      rawText = await rawResp.text();
    }
    let payload;
    try {
      payload = JSON.parse(rawText);
    } catch {
      return res.status(502).json({ error: `${filePath} on GitHub is not valid JSON.` });
    }
    return res.json({
      exists: true,
      path: filePath,
      sha: typeof data?.sha === 'string' ? data.sha : null,
      payload,
    });
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 502;
    return res.status(status).json({ error: err?.message || 'Failed to read question file from GitHub.' });
  }
});

githubRouter.put('/file', async (req, res) => {
  const cfg = getGitHubConfig();
  if (cfg.error) return res.status(500).json({ error: cfg.error });
  if (!cfg.token) {
    return res.status(503).json({
      error: 'GitHub sync token is not configured on this server. Add GIT_TOKEN (or GH_TOKEN / REPO_SYNC_TOKEN) in Settings > Secrets to enable auto-upload.',
    });
  }
  const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
  if (!isValidExamId(id)) {
    return res.status(400).json({ error: 'Invalid exam ID.' });
  }
  let cleanPayload;
  try {
    cleanPayload = sanitizePublicRepoPayload(id, req.body?.payload);
  } catch (err) {
    return res.status(err?.status || 400).json({ error: err?.message || 'Invalid exam payload.' });
  }

  const filePath = `data/exams/${id}.json`;
  const apiPath = `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${filePath}`;
  const contentB64 = Buffer.from(`${JSON.stringify(cleanPayload, null, 2)}\n`, 'utf8').toString('base64');
  const isUpdate = Boolean(req.body?.isUpdate);

  const attemptPut = async (sha) => {
    const verb = sha || isUpdate ? 'update' : 'add';
    const commitBody = {
      message: `chore(exams): ${verb} ${filePath} [skip ci]`,
      content: contentB64,
      branch: cfg.branch,
      ...(sha ? { sha } : {}),
    };
    return githubFetch(apiPath, cfg, { method: 'PUT', body: commitBody });
  };

  try {
    let sha = await getGitHubFileSha(cfg, filePath);
    let resp = await attemptPut(sha);
    if (resp.status === 409) {
      sha = await getGitHubFileSha(cfg, filePath);
      resp = await attemptPut(sha);
    }
    if (!resp.ok) {
      const err = mapGitHubFailure(resp.status, 'Could not upload question file to GitHub.');
      return res.status(err.status).json({ error: err.message });
    }
    const result = await resp.json();
    return res.json({
      ok: true,
      path: filePath,
      sha: typeof result?.content?.sha === 'string' ? result.content.sha : null,
      commitSha: typeof result?.commit?.sha === 'string' ? result.commit.sha : null,
    });
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 502;
    return res.status(status).json({ error: err?.message || 'Failed to upload question file to GitHub.' });
  }
});

githubRouter.delete('/file', async (req, res) => {
  const cfg = getGitHubConfig();
  if (cfg.error) return res.status(500).json({ error: cfg.error });
  if (!cfg.token) {
    return res.status(503).json({ error: 'GitHub sync token is not configured on this server. Add GH_TOKEN in Settings > Secrets.' });
  }
  const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
  if (!isValidExamId(id)) {
    return res.status(400).json({ error: 'Invalid exam ID.' });
  }
  const filePath = `data/exams/${id}.json`;
  const apiPath = `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${filePath}`;

  try {
    const sha = await getGitHubFileSha(cfg, filePath);
    if (!sha) {
      return res.json({ ok: true, deleted: false, path: filePath });
    }
    const resp = await githubFetch(apiPath, cfg, {
      method: 'DELETE',
      body: {
        message: `chore(exams): remove ${filePath} [skip ci]`,
        sha,
        branch: cfg.branch,
      },
    });
    if (resp.status === 404) {
      return res.json({ ok: true, deleted: false, path: filePath });
    }
    if (!resp.ok) {
      const err = mapGitHubFailure(resp.status, 'Could not delete question file from GitHub.');
      return res.status(err.status).json({ error: err.message });
    }
    const result = await resp.json();
    return res.json({
      ok: true,
      deleted: true,
      path: filePath,
      commitSha: typeof result?.commit?.sha === 'string' ? result.commit.sha : null,
    });
  } catch (err) {
    const status = Number.isInteger(err?.status) ? err.status : 502;
    return res.status(status).json({ error: err?.message || 'Failed to delete question file from GitHub.' });
  }
});

githubRouter.use((err, _req, res, _next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (err?.type === 'entity.too.large' || err?.status === 413) {
    return res.status(413).json({ error: 'Question file payload is too large (max 2 MB).' });
  }
  if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }
  return res.status(500).json({ error: 'Internal server error.' });
});

app.use('/api/github', githubRouter);

app.use('/assets', express.static(path.join(__dirname, 'assets'), {
  dotfiles: 'ignore',
  etag: true,
  lastModified: true,
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
}));
app.use('/data', express.static(path.join(__dirname, 'data'), { dotfiles: 'ignore', maxAge: '10m' }));

const htmlPages = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/exam.html', 'exam.html'],
  ['/admin.html', 'admin.html'],
  ['/history.html', 'history.html'],
  ['/leaderboard.html', 'leaderboard.html'],
  ['/result.html', 'result.html'],
  ['/404.html', '404.html'],
]);

for (const [route, file] of htmlPages) {
  app.get(route, (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, file));
  });
}

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found' });
  }
  if (req.accepts('html') && !req.path.includes('.')) {
    return res.status(404).sendFile(path.join(__dirname, '404.html'));
  }
  return res.status(404).type('text/plain').send('Not found');
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`JU-D Exam Portal listening on http://0.0.0.0:${PORT}`);
});

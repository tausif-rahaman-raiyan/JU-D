import express from 'express';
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

// Dynamically serve Firebase web configuration (never commit real keys).
app.get('/assets/js/firebase-config.js', (_req, res, next) => {
  const config = loadFirebaseConfig();
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');

  if (config) {
    return res.send(`export const firebaseConfig = ${JSON.stringify(config)};\n`);
  }

  const localConfigPath = path.join(__dirname, 'assets', 'js', 'firebase-config.js');
  if (fs.existsSync(localConfigPath)) {
    return next();
  }

  return res.send('export const firebaseConfig = null;\n');
});

app.use('/assets', express.static(path.join(__dirname, 'assets'), { dotfiles: 'ignore' }));
app.use('/data', express.static(path.join(__dirname, 'data'), { dotfiles: 'ignore' }));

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
    res.sendFile(path.join(__dirname, file));
  });
}

app.use((req, res) => {
  if (req.accepts('html') && !req.path.includes('.')) {
    return res.status(404).sendFile(path.join(__dirname, '404.html'));
  }
  return res.status(404).type('text/plain').send('Not found');
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`JU-D Exam Portal listening on http://0.0.0.0:${PORT}`);
});

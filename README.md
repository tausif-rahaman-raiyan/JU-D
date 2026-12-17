# JU-D Exam Portal

A zero-build, pure HTML/CSS/ES-module online exam platform for **Jahangirnagar University D-Unit** preparation, hosted on **GitHub Pages** and backed by **Firebase Authentication** + **Cloud Firestore** (Spark free plan compatible).

- **No Cloudflare, no custom backend, no `API_BASE_URL`.**
- **Relative `./` paths throughout** so the site works cleanly at `https://<username>.github.io/JU-D/` as well as locally.
- **No committed Firebase credentials** — `.github/workflows/deploy.yml` generates `assets/js/firebase-config.js` at deploy time from GitHub Actions secrets.

---

## Features

- **Admin Console (`admin.html`)**: Restricted strictly to `tausifrahamanraiyan6565@gmail.com` with `email_verified == true` (enforced inside `firestore.rules` via `request.auth.token.email`). Includes KPI dashboard, exam search/filter, Create/Edit Exam, Publish/Unpublish toggle, Duplicate, Delete (with confirm modal), 3-mode question entry (drag-and-drop JSON upload, paste JSON, manual editor with reorder), live `Valid X/X` preview + duplicate-question warnings, Attempts audit/filter/sort/pagination, **Recalculate & verify scores**, CSV export, attempt reset, and student GPA editing.
- **Student Home (`index.html`)**: Split-screen Calm Focus authentication (Sign In, Sign Up, Google sign-in with redirect fallback, Forgot password with cooldown, Email verification screen with 60s resend cooldown), followed by a live list of published exams with subject chips (`All`, `Botany`, `Zoology`, `Chem 1st`, `Chem 2nd`, `IQ`, `Bengali`, `English`), search, skeletons, and attempt status badges.
- **Mandatory GPA System**: `gpaMarks = SSC × 0.75 + HSC × 1.25` (max `10.00`), computed using integer arithmetic and rounded to 2 decimals. Students must save SSC/HSC GPA before starting their first exam; it locks once the first attempt starts (admin can still edit it anytime).
- **Integer Milli-Marks & Result /100 (`result.html`)**: Default JU-D preset is **80 questions × 1.125 = 90 marks** (`1125` milli-marks per question, `-200` milli-marks negative marking, 50 min) plus **10 GPA marks = 100**. Full `questionsSnapshot` is saved after submission so review stays intact even if an exam is later edited or deleted.
- **Exam Runner (`exam.html`)**: Pre-start confirmation gate, atomic one-attempt creation (`attempts/{examId}_{uid}`), full-paper single-page layout with filter chips (`All`, `Unanswered`, `Marked`), server-clock-anchored timer (amber at 10 min, red pulse at 5 min, warnings at 10/5/1 min), single-tab `BroadcastChannel` lock, debounced 2.5s autosave with offline persistence, smooth-scrolling question palette (5 states + mobile bottom sheet), option strike-through, font-size switcher, keyboard shortcuts (`A–D`/`1–4`, `←`/`→`, `M`, `C`, `Enter`), tab-switch warning, and late-submit reconciliation.
- **History & Leaderboards (`history.html`, `leaderboard.html`)**: Full attempt archive plus per-exam and overall leaderboards ranked by total score desc → time taken asc → submission time asc.

---

## 1. Firebase Console Setup

1. Open [Firebase Console](https://console.firebase.google.com/) and select your project (e.g. `new-mess-e4e5a`).
2. **Authentication → Sign-in method**:
   - Enable **Email/Password** (leave "Email link" disabled unless desired).
   - Enable **Google** and choose a project support email.
3. **Authentication → Settings → Authorized domains**:
   - Add `tausif-rahaman-raiyan.github.io` (and `localhost` / `127.0.0.1` for local testing).
4. **Authentication → Templates** (optional branding):
   - Customize **Email address verification** and **Password reset** sender name (e.g. `JU-D Exam Portal`) and subject lines.
   - *Note*: Firebase Authentication sends a verification **link**, not a typed 6-digit code. See **Appendix A** below if you later want typed OTP codes.
5. **Cloud Firestore**:
   - Create a Firestore database in **Production mode** in a region close to Bangladesh (e.g. `asia-south1` or `asia-southeast1`).
   - Deploy `firestore.rules` and `firestore.indexes.json` using the Firebase CLI:
     ```bash
     npm install -g firebase-tools
     firebase login
     firebase use --add   # pick your Firebase project
     firebase deploy --only firestore:rules,firestore:indexes
     ```
   - *(Or paste `firestore.rules` into **Firestore → Rules → Publish**.)*
6. **Project Settings → Your apps → Web app**:
   - Register a Web app (no need to enable Firebase Hosting) and copy the 7 config values.

---

## 2. Restrict Your Firebase Web API Key

Firebase web API keys are safe to serve to browsers when security rules enforce access, and you should still restrict the key so other sites cannot reuse it:

1. Open [Google Cloud Console → Credentials](https://console.cloud.google.com/apis/credentials) for your Firebase project.
2. Click your **Browser key** (auto-created by Firebase).
3. Under **Application restrictions**, choose **Websites** and add:
   - `https://tausif-rahaman-raiyan.github.io/JU-D/*`
   - `https://tausif-rahaman-raiyan.github.io/*`
   - `http://localhost:3000/*` (only while developing locally)
4. Under **API restrictions**, restrict the key to **Identity Toolkit API**, **Token Service API**, **Cloud Firestore API**, **Firebase Installations API**, and (if using Analytics) **Firebase Management / Measurement APIs**.
5. Save.

---

## 3. Configure GitHub Secrets & GitHub Pages

1. In your GitHub repo (`Settings → Secrets and variables → Actions`), add these **Repository secrets** (from your Firebase Web app config):
   - `FIREBASE_API_KEY`
   - `FIREBASE_AUTH_DOMAIN`
   - `FIREBASE_PROJECT_ID`
   - `FIREBASE_STORAGE_BUCKET`
   - `FIREBASE_MESSAGING_SENDER_ID`
   - `FIREBASE_APP_ID`
   - `FIREBASE_MEASUREMENT_ID` *(optional; Analytics loads lazily only when set)*
2. In your GitHub repo (`Settings → Pages`), set **Source** to **GitHub Actions**.
3. Push to `main` (or trigger **Actions → Deploy JU-D Exam Portal to GitHub Pages → Run workflow**).
   - The workflow stages only the static site (`index.html`, `exam.html`, `result.html`, `history.html`, `leaderboard.html`, `admin.html`, `404.html`, `.nojekyll`, `assets/`, `data/`) into `_site/`, generates `_site/assets/js/firebase-config.js`, syntax-checks every ES module, and deploys via `actions/deploy-pages`.

---

## 4. Running Locally

```bash
cp assets/js/firebase-config.example.js assets/js/firebase-config.js
# Fill in your Firebase Web config values (this file is gitignored)

npm install
npm run dev
# Open http://localhost:3000
```

Alternatively, define `FIREBASE_API_KEY`, `FIREBASE_AUTH_DOMAIN`, `FIREBASE_PROJECT_ID`, `FIREBASE_STORAGE_BUCKET`, `FIREBASE_MESSAGING_SENDER_ID`, `FIREBASE_APP_ID`, and optional `FIREBASE_MEASUREMENT_ID` in a local `.env` file (see `.env.example`). `server.js` serves `/assets/js/firebase-config.js` dynamically from those environment variables first, falling back to `firebase-applet-config.json` (used in AI Studio preview) or a local gitignored `assets/js/firebase-config.js`.

---

## 5. Question JSON Format

Download a template directly inside **Admin Console → Create / Edit Exam**, or use `data/questions.sample.json`:

```json
{
  "exam": {
    "title": "JU-D Full Model Test 01",
    "description": "Bangla + English D-Unit practice paper.",
    "subject": "Botany",
    "durationMinutes": 50,
    "totalQuestions": 80,
    "marksPerQuestion": 1.125,
    "negativeMarking": 0.20,
    "shuffleQuestions": true,
    "shuffleOptions": true,
    "status": "draft",
    "instructions": ["Each correct answer awards 1.125 marks."]
  },
  "questions": [
    {
      "id": "q1",
      "question": "কোষের শক্তিঘর (Powerhouse of the cell) কোনটি?",
      "subject": "Botany",
      "options": {
        "A": "রাইবোজোম",
        "B": "মাইটোকন্ড্রিয়া",
        "C": "গলগি বডি",
        "D": "লাইসোজোম"
      },
      "answer": "B",
      "explanation": "মাইটোকন্ড্রিয়া ATP উৎপাদন করে।",
      "image": null
    }
  ]
}
```

Valid `subject` values: `Botany`, `Zoology`, `Chem 1st`, `Chem 2nd`, `IQ`, `Bengali`, `English`.

### Hosting Questions in Your GitHub Repo (Fast Mode)

To avoid loading 80+ question documents from Firestore on every exam start, choose **GitHub Repo — `data/exams/*.json` (Fastest)** in **Admin Console → Create / Edit Exam** (this is the default):

1. Import or write your questions (including `answer` and `explanation`) in the editor as usual.
2. Click **Save & Download Repo JSON**.
   - **0 question documents** are uploaded to Firebase.
   - Only **1 metadata doc** (`exams/{examId}`) and **1 private answer-key bundle doc** (`examKeys/{examId}`) are saved in Firestore so answers remain hidden from your public GitHub repository.
   - A stripped public file `<examId>.json` (with all `answer` and `explanation` fields removed) downloads automatically.
3. Upload that file into `data/exams/<examId>.json` in your repository (see `data/exams/bio-sample-01.json` for an example) and wait ~1 minute for GitHub Pages to deploy, then publish the exam.
4. Students load the full question paper in a single cached static fetch from GitHub Pages; only their attempt progress and submitted answers are written to Firestore.

If you ever need to publish an exam immediately without pushing to GitHub, switch **Question storage** to **Firebase Database**.

---

## 6. Spark (Free Plan) Quotas & Security Notes

- **Spark daily limits**: 50,000 reads, 20,000 writes, 20,000 deletes, 1 GiB storage. All list queries are bounded (`limit(100)`–`limit(500)`), repo-hosted exams use 0 Firestore reads for questions, answer keys are bundled into a single `examKeys/{examId}` doc (1 read on submit), autosaves are debounced to 2.5s, and leaderboards are cached in session memory (45s) and capped to 25 exams in the overall view.
- **Provisional vs. Verified scores (Spark trade-off)**: Because the Spark plan does not include Cloud Functions triggers, once a student submits (`status = "submitted"`), their `answers` become permanently immutable and the browser grades the attempt once (`verified: false`) and writes one leaderboard entry (`verified: false`). Students cannot alter submitted answers, spoof GPA, or exceed `totalMarksMilli`. In **Admin Console → Attempts**, click **Recalculate & verify** to re-grade against immutable answers + `examKeys`, flag any tampered provisional scores (`scoreMismatch: true`), and mark valid rows `verified: true`.
- **Firebase App Check (recommended)**: In **Firebase Console → App Check**, register your site with reCAPTCHA v3 (or Enterprise) and enable enforcement for Firestore once verified so only your web origin can send requests.
- **Known limitations**:
  - Client-side grading relies on admin verification unless you deploy Appendix B on the Blaze plan.
  - Tab-switch detection uses browser visibility/blur events and cannot block external devices or OS-level screen split tools.
  - Firebase Authentication's built-in email verification sends a clickable link, not a 6-digit typed code (see Appendix A).

---

## 7. Troubleshooting

| Symptom | Cause & Fix |
| --- | --- |
| Banner says `firebase-config.js could not be loaded` | Verify all 6 required `FIREBASE_*` secrets are set and GitHub Actions ran after adding them. |
| `auth/unauthorized-domain` | Add `tausif-rahaman-raiyan.github.io` (or `localhost`) under Firebase Auth → Settings → Authorized domains. |
| `auth/operation-not-allowed` | Enable Email/Password (or Google) under Firebase Auth → Sign-in method. |
| `Missing or insufficient permissions` on login or exam start | Confirm `firestore.rules` is deployed to the **same** Firebase project and that the user's email is verified. |
| `Quota exceeded` | Daily Spark quota reached; resets at midnight Pacific time. |
| Admin lands on student home | Ensure the signed-in account is `tausifrahamanraiyan6565@gmail.com` with a verified email (and no `?view=student` query param). |
| GitHub Pages returns 404 on `/JU-D/` | Check `Settings → Pages → Source` is set to **GitHub Actions** and the latest workflow run succeeded. |

---

## Appendix A — Optional 6-Digit OTP Verification (Blaze Plan)

Firebase's built-in `sendEmailVerification` always sends a clickable link. To use a typed 6-digit OTP code instead, upgrade to Firebase **Blaze**, install an email provider SDK (e.g. Resend, Postmark, or SendGrid), store an API key in Firebase Functions Secrets (`firebase functions:secrets:set MAIL_API_KEY`), and add two callable functions:

1. `requestEmailOtp`: generates a cryptographically random 6-digit code (`crypto.randomInt(100000, 1000000)`), stores its salted SHA-256 hash + 10-minute expiry + 5-attempt counter + 60s rate limit inside a private `emailOtps/{uid}` collection (denied to all clients in `firestore.rules`), and sends the code via your email provider.
2. `verifyEmailOtp`: checks expiry/attempts, compares hashes with `crypto.timingSafeEqual`, deletes `emailOtps/{uid}`, and calls `admin.auth().updateUser(uid, { emailVerified: true })`.

## Appendix B — Optional Authoritative Server-Side Grading (Blaze Plan)

When upgraded to Blaze, remove the student one-time grading branch in `firestore.rules` (and owner `create` on `/leaderboard/{examId}/entries/{uid}`) and deploy a Firestore v2 trigger (`onDocumentUpdated("attempts/{attemptId}")`) that fires whenever `before.status === "in_progress" && after.status === "submitted"`:

```js
import { onDocumentUpdated } from "firebase-functions/v2/firestore";
import { initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore } from "firebase-admin/firestore";

initializeApp();
const db = getFirestore();

export const gradeSubmittedAttempt = onDocumentUpdated("attempts/{attemptId}", async (event) => {
  const before = event.data?.before.data();
  const after = event.data?.after.data();
  if (!before || !after || before.status === "submitted" || after.status !== "submitted") return;

  const { examId, uid, answers = {}, order = [], marksPerQuestionMilli, negativeMarkingMilli, totalMarksMilli, gpaSnapshot } = after;
  const [qSnap, kSnap] = await Promise.all([
    db.collection(`exams/${examId}/questions`).get(),
    db.collection(`examKeys/${examId}/answers`).get(),
  ]);
  const keys = new Map(kSnap.docs.map((d) => [d.id, d.data()]));
  const qs = new Map(qSnap.docs.map((d) => [d.id, d.data()]));

  let correct = 0, wrong = 0, skipped = 0;
  for (const qid of order) {
    const k = keys.get(String(qid));
    const ans = answers[qid];
    if (!k || !ans) skipped += 1;
    else if (ans === k.answer) correct += 1;
    else wrong += 1;
  }

  const rawExamMilli = correct * marksPerQuestionMilli - wrong * negativeMarkingMilli;
  const examMarksMilli = Math.max(0, rawExamMilli);
  const gpaMarksMilli = gpaSnapshot?.gpaMarksMilli || 0;
  const totalScoreMilli = examMarksMilli + gpaMarksMilli;
  const maxTotalMilli = totalMarksMilli + 10000;

  const batch = db.batch();
  batch.update(event.data.after.ref, {
    correct, wrong, skipped, rawExamMilli, examMarksMilli, gpaMarksMilli,
    totalScoreMilli, maxTotalMilli,
    accuracy: correct + wrong ? Math.round((correct * 1000) / (correct + wrong)) / 10 : 0,
    verified: true, scoreMismatch: false,
    gradedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
  });
  batch.set(db.doc(`leaderboard/${examId}/entries/${uid}`), {
    uid, examId, name: after.name, photoURL: null,
    examMarksMilli, totalMarksMilli, gpaMarksMilli, totalScoreMilli, maxTotalMilli,
    correct, wrong, skipped, timeTakenSeconds: after.timeTakenSeconds || 0,
    verified: true, submittedAt: after.submittedAt, gradedAt: FieldValue.serverTimestamp(),
  });
  await batch.commit();
});
```

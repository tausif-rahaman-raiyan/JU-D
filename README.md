# JU-D Firebase Exam Portal

Static GitHub Pages application under /JU-D/, using Firebase Authentication and Cloud Firestore. No Cloudflare Worker and no API_BASE_URL.

## Current repository architecture

- Firebase web configuration is generated during Actions deployment from seven repository secrets into assets/js/firebase-config.js. Do not commit that generated file.
- users/{uid}: public profile and GPA.
- exams/{examId}: title, subject, status, duration, integer milli-mark configuration and exam window.
- exams/{examId}/questions/{qid}: question and four options only; no answer key.
- examKeys/{examId}/answers/{qid}: correct answer and explanation; admin-only until a student's attempt is submitted.
- attempts/{examId}_{uid}: deterministic one-attempt record, answers, ordering, GPA snapshot, timing and review snapshot.
- leaderboard/{examId}/entries/{uid}: published score row.
- overallLeaderboard/{uid}: optional aggregate row, written by trusted admin process.

## Firebase Console setup

1. Create a Firebase project and register a Web app.
2. Authentication -> Sign-in method: enable Email/Password and Google.
3. Authentication -> Settings -> Authorized domains: add tausif-rahaman-raiyan.github.io and localhost.
4. Authentication -> Templates: customize verification and password reset messages. Verification is a clickable email link, not a typed OTP.
5. Create Firestore in production mode.
6. Deploy rules and indexes from the repository:
   `npm install -g firebase-tools`
   `firebase login`
   `firebase use --add`
   `firebase deploy --only firestore:rules,firestore:indexes`
7. Google Cloud Console -> APIs & Services -> Credentials: restrict the Firebase browser API key by HTTP referrer to https://tausif-rahaman-raiyan.github.io/* and http://localhost:*. Restrict API usage to the Firebase APIs required by the app.

## GitHub Pages deployment

1. Repository Settings -> Secrets and variables -> Actions -> New repository secret.
2. Add FIREBASE_API_KEY, FIREBASE_AUTH_DOMAIN, FIREBASE_PROJECT_ID, FIREBASE_STORAGE_BUCKET, FIREBASE_MESSAGING_SENDER_ID, FIREBASE_APP_ID, FIREBASE_MEASUREMENT_ID.
3. Repository Settings -> Pages -> Build and deployment -> Source: GitHub Actions.
4. Actions -> Deploy Firebase exam portal -> Run workflow.
5. Expected URL: https://tausif-rahaman-raiyan.github.io/JU-D/

## First admin login

Sign in using tausifrahamanraiyan6565@gmail.com and verify its email. Admin authorization is derived from the verified Firebase ID token email in Firestore rules. Never grant admin by editing users/{uid}.role.

## Milli-marks

Store marks as integers multiplied by 1000. For example, 1.125 marks is 1125 milli-marks; 90 marks is 90000. Convert to decimal only for display. GPA marks use the same milli scale: 10.00 points is 10000.

## GPA calculation

gpaMarks = SSC x 0.75 + HSC x 1.25, capped at 10.00 and rounded to two decimal places. Save an immutable GPA snapshot on each attempt.

## Security and grading caveat

A browser-only app cannot securely grade an exam or enforce a server clock against a malicious client. Firestore rules can protect the answer-key collection and one-attempt document creation, but a client-generated score or review snapshot can be forged. For authoritative grading, use a trusted Cloud Function/Admin SDK and server timestamps. That requires a Firebase billing configuration that supports deployed functions. Do not treat browser-only marks as tamper-proof.

## OTP appendix (optional)

Firebase built-in verification uses an email link. A typed OTP requires a trusted Cloud Function plus an email provider, cryptographically random code generation, hashed code storage, expiry, rate limits and attempt limits. Never store or validate OTPs only in browser code.

## Test checklist

- [ ] Email/password signup, verification link and verified login
- [ ] Google sign-in and authorized-domain configuration
- [ ] Unverified account cannot read published exams or create attempts
- [ ] Admin email is verified and matches exactly
- [ ] Student cannot read answer keys before submission
- [ ] Student cannot create a second deterministic attempt
- [ ] GPA is saved and copied into attempt snapshot
- [ ] Autosave, refresh-resume, offline recovery and submit
- [ ] Result totals stay within 100.00
- [ ] Leaderboard order: total descending, time ascending, submittedAt ascending
- [ ] Admin question validation and CSV export

## Troubleshooting

- unauthorized-domain: add tausif-rahaman-raiyan.github.io under Firebase Authentication -> Authorized domains.
- permission-denied: verify the user email, deployed Firestore rules, document ownership and exam status.
- missing-index: open the Firestore error link and create the requested composite index, then update firestore.indexes.json.
- blank page: open browser DevTools Console; check generated assets/js/firebase-config.js and Actions logs.
- Firebase config missing: confirm all seven Actions secrets exist and rerun the workflow.
- Pages 404: ensure Pages source is GitHub Actions and the workflow deploys the artifact; use relative ./asset paths under /JU-D/.

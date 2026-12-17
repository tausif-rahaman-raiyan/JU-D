# JU-D Firebase Exam Platform

Static Vanilla JS with Firebase Authentication and Cloud Firestore only. No Worker or API_BASE_URL.

Data model: users/{uid} profile; exams/{id} metadata; exams/{id}/questions/{qid} public question/options; examKeys/{id}/answers/{qid} private answer/explanation; attempts/{examId}_{uid} one-time attempt; leaderboard/{examId}/entries/{uid} score summary.

Firebase setup: enable Email/Password and Google providers; add the GitHub Pages hostname and localhost to Authentication Authorized domains; create Firestore in Production mode; customize verification email. Firebase built-in verification sends a link, not a typed 6-digit OTP. The exact admin email is tausifrahamanraiyan6565@gmail.com and must be verified.

Deploy Firestore rules/indexes: install firebase-tools, firebase login, firebase use --add, firebase deploy --only firestore:rules,firestore:indexes. Review rules before real use.

GitHub Actions secrets: FIREBASE_API_KEY, FIREBASE_AUTH_DOMAIN, FIREBASE_PROJECT_ID, FIREBASE_STORAGE_BUCKET, FIREBASE_MESSAGING_SENDER_ID, FIREBASE_APP_ID, FIREBASE_MEASUREMENT_ID. Add under Settings -> Secrets and variables -> Actions. Workflow generates assets/js/firebase-config.js during deployment. The generated web config is public in browser; this is normal. Restrict API key HTTP referrers to https://tausif-rahaman-raiyan.github.io/* and http://localhost:* and restrict API access to Firebase Auth and Firestore. Pages source must be GitHub Actions. URL: https://tausif-rahaman-raiyan.github.io/JU-D/ .

Local development: copy assets/js/firebase-config.example.js to assets/js/firebase-config.js, fill your web config, run python -m http.server 8000. Never commit the generated config.

Admin creates exams by uploading/pasting JSON in the editor. Schema is in data/questions.sample.json. Question text/options and answer keys are saved in separate collections. Firestore rules prevent key reads until a submitted attempt exists. Attempt document ID is deterministic to prevent a second attempt. Rules derive admin status from verified auth email, not a client role field.

Security limitations: grading is client-side after submit, so a technically skilled student can tamper with their score. Treat scores as provisional and have admin verify against immutable answers. Authoritative grading requires a Cloud Function/Admin SDK (Blaze plan), which is not included because this platform is client-only. OTP mode similarly requires Cloud Functions plus Resend/SendGrid, hashed codes, 10-minute expiry and max five attempts (Blaze). App Check is recommended. Browser tab checks are not proctoring. Spark quotas commonly include 50k reads/day and 20k writes/day; check current pricing. Test auth, verification, roles, key denial, one attempt, resume, autosave, timer, submit and rules before live exams.
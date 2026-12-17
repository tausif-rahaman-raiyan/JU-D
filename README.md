# JU-D Exam Portal — Firebase Spark (Free) Setup

This project intentionally uses Firebase Authentication and Cloud Firestore only. It does not use Cloud Functions, Cloud Run, paid APIs, or Blaze-only services.

## GitHub Pages
Configure seven GitHub Actions secrets: FIREBASE_API_KEY, FIREBASE_AUTH_DOMAIN, FIREBASE_PROJECT_ID, FIREBASE_STORAGE_BUCKET, FIREBASE_MESSAGING_SENDER_ID, FIREBASE_APP_ID, FIREBASE_MEASUREMENT_ID. Push to main to deploy.

## Firebase setup
1. Enable Email/Password and Google providers in Firebase Authentication.
2. Add tausif-rahaman-raiyan.github.io to Authentication > Settings > Authorized domains.
3. Create the Firestore database.
4. Deploy rules and indexes using Firebase CLI: firebase deploy --only firestore:rules,firestore:indexes.
5. No Cloud Functions deployment is needed. Keep the project on the Spark plan.

## Admin
The verified email tausifrahamanraiyan6565@gmail.com is the admin. Role fields in user documents are not trusted.

## Grading limitation
The browser calculates scores after submission and writes its own result/leaderboard entry. Firestore rules restrict when these writes occur, but a determined user can manipulate browser code or their own score. Truly authoritative grading requires a trusted server such as Cloud Functions, which is excluded by the free Spark requirement.

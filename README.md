# JU-D Exam Portal
Static frontend: GitHub Pages. Authentication and database: Firebase Authentication + Firestore. Trusted grading and deadline-aware submission: Firebase Cloud Functions.

## GitHub Pages
Set Actions secrets FIREBASE_API_KEY, FIREBASE_AUTH_DOMAIN, FIREBASE_PROJECT_ID, FIREBASE_STORAGE_BUCKET, FIREBASE_MESSAGING_SENDER_ID, FIREBASE_APP_ID, FIREBASE_MEASUREMENT_ID. Push to main; the workflow creates the Firebase config file and deploys Pages.

## Firebase deployment
1. Enable Email/Password and Google sign-in.
2. Add tausif-rahaman-raiyan.github.io to Authentication authorized domains.
3. Deploy Firestore rules/indexes: firebase deploy --only firestore:rules,firestore:indexes
4. Install Node.js 20: cd functions && npm install
5. Deploy functions: firebase deploy --only functions
6. Cloud Functions require the Firebase Blaze billing plan. Configure budget alerts before enabling billing.
7. Confirm both submitAttempt and gradeSubmittedAttempt are deployed before real exams.

## Admin
Only verified account tausifrahamanraiyan6565@gmail.com is the administrator. Document role fields are never trusted.

## GPA
Students must enter GPA from 0.00 to 5.00 before the first exam. The first-attempt transaction locks GPA and saves a GPA snapshot in the attempt.

## Question JSON
Use a JSON object containing a questions array. Each question requires a unique id, question, options A/B/C/D, and answer A/B/C/D. Explanation is optional.

## Important
Student submissions go through the submitAttempt callable. It uses server time and prevents answer updates after the server-side deadline. gradeSubmittedAttempt calculates results and writes the leaderboard using Admin SDK. The visible browser timer is only a countdown display.

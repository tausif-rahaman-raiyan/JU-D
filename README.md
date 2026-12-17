# JU-D Exam Portal
GitHub Pages frontend + Firebase Authentication/Firestore + Cloud Functions trusted grading.

## Setup
1. Enable Email/Password and Google sign-in in Firebase Authentication.
2. Add tausif-rahaman-raiyan.github.io to Authentication authorized domains.
3. Add the seven Firebase config secrets used by the GitHub Actions workflow.
4. Deploy Firestore rules/indexes: firebase deploy --only firestore:rules,firestore:indexes
5. Install Node 20 dependencies: cd functions && npm install
6. Deploy grading trigger: firebase deploy --only functions
7. Cloud Functions require the Firebase Blaze plan. Configure billing budget alerts first.
8. Confirm gradeSubmittedAttempt is active before using results or leaderboard.

Admin is the verified account tausifrahamanraiyan6565@gmail.com. GPA must be 0–5 and is locked by the first attempt transaction. Browser timer is only a UI timer; server-authoritative deadline enforcement requires a callable submit endpoint.

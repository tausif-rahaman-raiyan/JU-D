// Copy this file to assets/js/firebase-config.js for local static development.
// In production on GitHub Pages, .github/workflows/deploy.yml generates firebase-config.js
// automatically from your 7 GitHub Actions secrets.
// Firebase web config is public by design; security is enforced by Firestore Security Rules,
// Authorized Domains, and Google Cloud API key HTTP-referrer restrictions.
export const firebaseConfig = {
  apiKey: "YOUR_API_KEY",
  authDomain: "YOUR_PROJECT.firebaseapp.com",
  projectId: "YOUR_PROJECT",
  storageBucket: "YOUR_PROJECT.firebasestorage.app",
  messagingSenderId: "YOUR_MESSAGING_SENDER_ID",
  appId: "YOUR_APP_ID",
  measurementId: "G-XXXXXXXXXX",
};
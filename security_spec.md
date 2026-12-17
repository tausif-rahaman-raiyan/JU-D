# Security Specification — JU-D Exam Portal

## Roles & Identity
- **Unauthenticated / Unverified user**: Denied all Firestore access.
- **Verified Student**: `request.auth != null && request.auth.token.email_verified == true`.
- **Verified Admin**: `request.auth.token.email == 'tausifrahamanraiyan6565@gmail.com' && request.auth.token.email_verified == true`. Never inferred from a client-written field.

## Access Matrix

| Path | Student (verified) | Admin (verified) | Notes |
| --- | --- | --- | --- |
| `/users/{uid}` | get/create/update own (scoped) | get/list (<=500), update `gpa` | No delete; `role` immutable; `gpa` locked once `attemptsStarted == true`. |
| `/exams/{examId}` | get/list (<=100) if `published` (or has attempt) | full CRUD | `totalMarksMilli == totalQuestions * marksPerQuestionMilli`; optional `questionSource` (`firestore` \| `repo`) and `questionsPath` (`^data/exams/[a-zA-Z0-9_\-]+\.json$`). |
| `/exams/{examId}/questions/{qid}` | get/list (<=500) if exam published or has attempt | full CRUD | Strictly 4 options A–D; no answers stored here (unused when `questionSource == 'repo'`). |
| `/examKeys/{examId}` | get only if own attempt is `submitted`; list denied | full CRUD | Single-doc bundled answer key (`{ answers, count, updatedAt }`, `count == answers.size()` <= 500) when <= 700 KB. |
| `/examKeys/{examId}/answers/{qid}` | get/list (<=500) only if own attempt is `submitted` | full CRUD | Legacy/overflow per-question answer keys; prevents peeking before submission. |
| `/attempts/{examId}_{uid}` | get own (incl. null probe), list own (<=100), create once, update (autosave / submit / grade-once) | get/list (<=500), update grade, delete | `answers` frozen after submit or past 60s grace window; `tabSwitchCount` monotonic. |
| `/leaderboard/{examId}/entries/{uid}` | get/list (<=100) for published exams, create own once (`verified: false`) | full CRUD | No email PII; must match submitted & graded attempt scores. |

## Known Spark-Plan Trade-Off
Because GitHub Pages + Firebase Spark (free) cannot run custom backend Cloud Functions on every submission, grading runs once client-side right after `status` becomes `submitted` and `answers` become immutable. Students cannot alter their answers, GPA, or `examMarksMilli > totalMarksMilli`, and entries are tagged `verified: false` until the administrator runs **Recalculate & verify** in `admin.html` (which re-grades from immutable `answers` + `examKeys` and flags mismatches). Upgrading to Blaze allows replacing this with an authoritative Cloud Function (included in `README.md`).

When `questionSource == 'repo'`, public questions (with `answer` and `explanation` stripped) live in `data/exams/<examId>.json` in the public GitHub repository so students load them in one static fetch, while the private `examKeys/{examId}` bundle stays in Firestore behind the `hasSubmittedAttempt` rule so students cannot inspect answers before submitting.

## Dirty Dozen Threat Scenarios
1. Unverified account using the admin email attempting to read `/users` or create an exam -> **DENIED**.
2. Student creating `/users/{uid}` with `role: "admin"` -> **DENIED**.
3. Student injecting unapproved shadow fields (e.g. `isAdmin`, `bonus`) on create/update -> **DENIED**.
4. Student reading or listing another student's `/users/{otherUid}` or `/attempts` -> **DENIED**.
5. Student modifying `gpa` after `attemptsStarted == true` -> **DENIED**.
6. Student saving out-of-range GPA or mismatched `gpaMarksMilli` -> **DENIED**.
7. Student reading a `draft` exam or its `questions` -> **DENIED**.
8. Student reading `/examKeys/{examId}` (bundle) or `/examKeys/{examId}/answers` while attempt is `in_progress`, or listing `/examKeys` -> **DENIED**.
9. Student creating an attempt with pre-filled `answers`, `status: "submitted"`, or forged `gpaSnapshot` -> **DENIED**.
10. Student modifying `answers` past the 60s grace window (or decrementing `tabSwitchCount`) -> **DENIED**.
11. Student modifying `answers` or re-writing grade after `gradedAt` is set -> **DENIED**.
12. Student creating a leaderboard entry with `verified: true` or mismatched score -> **DENIED**.
13. Admin creating a `questionSource: "repo"` exam with a missing `questionsPath`, path traversal (`../../etc/passwd`), or external URL (`https://evil.com/a.json`) -> **DENIED**.
14. Admin writing an `/examKeys/{examId}` bundle with mismatched `count != answers.size()`, empty `answers`, or unapproved fields -> **DENIED**.

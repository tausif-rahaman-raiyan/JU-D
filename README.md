# JU-D Online Exam Website

A responsive online MCQ exam portal with shuffled questions/options, countdown timer, question palette, review markers, negative marking, result review, admin dashboard, and a Cloudflare Worker API for server-side result validation and attempt registration.

## Live site

https://tausif-rahaman-raiyan.github.io/JU-D/

## Project structure

```text
.
├── index.html
├── admin.html
├── style.css
├── script.js
├── config.js
├── questions.json
├── history/
│   └── index.json
├── worker/
│   ├── wrangler.toml
│   └── src/index.js
└── .github/workflows/deploy.yml
```

## Current sample exam

The committed `questions.json` contains five demonstration questions. Replace these with the intended question bank and update `exam.totalQuestions`, `durationMinutes`, marks, and negative marking as needed.

**Security note:** this repository is public. The demonstration question file contains correct answers and explanations, which means visitors can inspect them. Do not publish a real exam's answer key or any real student records in a public repository. For a real exam, keep the question bank and results in a private backend/database and serve only the question text/options to candidates. GitHub Pages is a static public host.

## GitHub Pages deployment

1. Open repository **Settings → Pages**.
2. Set **Build and deployment → Source** to **GitHub Actions**.
3. Push changes to `main`. The workflow validates required files and the JSON question bank, then publishes the repository root.
4. The site URL is https://tausif-rahaman-raiyan.github.io/JU-D/.

The workflow file is `.github/workflows/deploy.yml`. It can also be started manually from **Actions**.

## Configure the Cloudflare Worker

The frontend is currently configured with a placeholder Worker URL in `config.js`. To enable server-side attempt checks and result saving:

1. In `worker/wrangler.toml`, set:
   - `GITHUB_OWNER = "tausif-rahaman-raiyan"`
   - `GITHUB_REPO = "JU-D"`
   - `GITHUB_BRANCH = "main"`
   - `ALLOWED_ORIGIN = "https://tausif-rahaman-raiyan.github.io"`
2. Install Wrangler and authenticate:
   ```bash
   cd worker
   npm install -g wrangler
   wrangler login
   ```
3. Create a fine-grained GitHub token scoped only to this repository with **Contents: Read and write** permission. Keep it private.
4. Set Worker secrets:
   ```bash
   wrangler secret put GITHUB_TOKEN
   wrangler secret put ADMIN_PASSWORD
   wrangler secret put ADMIN_SESSION_SECRET
   ```
5. Deploy:
   ```bash
   wrangler deploy
   ```
6. Copy the deployed Worker URL into `config.js` as `API_BASE_URL`, then commit and push.

Never put a GitHub token, admin password, or session secret in frontend JavaScript, HTML, or any public file.

## API routes

- `GET /api/check?examId=...&studentId=...` — check whether a candidate has an existing attempt.
- `POST /api/submit` — validate and save a result.
- `GET /api/my-result?... ` — retrieve the candidate's own result using the attempt ID.
- `POST /api/admin/login` — administrator login.
- `GET /api/admin/attempts` — list attempts (authenticated).
- `GET /api/admin/result?file=...` — retrieve a detailed result (authenticated).

## Important limitations

- LocalStorage, browser fingerprints, keyboard restrictions, and tab-switch tracking are not strong security controls. They can be bypassed.
- CORS is not authentication.
- The Worker validates submitted answers against the question bank, but a real high-stakes exam needs private question delivery, verified candidate identities, rate limiting, and server-side timing/attempt controls.
- GitHub Contents API is not a transactional database. Concurrent submissions can conflict. Use Cloudflare D1 or another transactional database for a larger or consequential exam.
- Results written to a public repository are publicly readable. Keep student information private; use a private data store and follow applicable privacy requirements.

## Local preview

Run a local static server from the repository root:

```bash
python -m http.server 8000
```

Then open http://localhost:8000. The Worker API must be separately deployed and configured for server-backed features.

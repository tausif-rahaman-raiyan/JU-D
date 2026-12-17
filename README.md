# JU-D Online Exam

This repository is configured for GitHub Actions-based GitHub Pages deployment.

## Deployment

1. Put the website files in the repository root: `index.html`, `admin.html`, `style.css`, `script.js`, `config.js`, `questions.json`, and `history/index.json`.
2. Open **Settings → Pages** and set **Build and deployment → Source** to **GitHub Actions**.
3. Push to `main`, or run **Actions → Build and deploy Online Exam to GitHub Pages → Run workflow**.
4. After the workflow succeeds, the site will be published at:
   https://tausif-rahaman-raiyan.github.io/JU-D/

The workflow validates the static site files and JSON question bank, uploads the repository root as the Pages artifact, and deploys it.

## Optional Cloudflare Worker deployment

The workflow also deploys `worker/` when both repository Actions secrets exist:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`

Add them under **Settings → Secrets and variables → Actions**. The Worker still needs its runtime secrets configured separately with Wrangler:

```bash
cd worker
wrangler secret put GITHUB_TOKEN
wrangler secret put ADMIN_PASSWORD
wrangler secret put ADMIN_SESSION_SECRET
wrangler deploy
```

Do not store GitHub or Cloudflare tokens in frontend files. Configure `worker/wrangler.toml` with this repository's owner/name and the Pages origin `https://tausif-rahaman-raiyan.github.io`.

## Security note

GitHub Pages is public static hosting. Never publish a question bank containing correct answers or real student records in a public repository. The Worker must serve a student-safe question payload and grade submissions server-side. For real exams, use a private repository for result storage and an authoritative server-side attempt registry. A browser-only lock is bypassable.

## Workflow

See [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml).

# Vertex / WhatsHired — WhatsApp AI job agent

Send your resume on WhatsApp; Vertex parses it, scores live jobs against your
profile, and helps you apply — each match with *why* it fits, gaps, and
hard blockers. Built by Ram Shetty (freelance Applied AI Developer, Orelyn).

## How it works
1. **Parse** — resume PDF → structured profile (skills, titles, experience, locations)
2. **Source** — Adzuna India feed + Greenhouse/Lever ATS boards (API-first, no scraping)
3. **Match** — LLM scorer with calibrated rules: experience minimums, location/salary
   preferences as soft signals, hard blockers only on clear failures
4. **Apply** — tiered: email auto-apply, assisted apply, inquiry agent; human tap required
5. **Retain** — proactive new-match sweep + weekly digest, deduped per user

Agents live in `agents/` (parser, matcher, tailor, coverletter, apply, inquiry,
editor), shared infrastructure in `lib/` (LLM gateway, jobs, ATS, store,
messaging, payments, webhook signature verification).

## Privacy & safety
- Inbound webhooks verified with HMAC-SHA256 (`META_APP_SECRET`/`WEBHOOK_SECRET`, fail-closed when set)
- `privacy` command explains data use; `delete my data` erases profile,
  applications and resume files
- Nothing is sent to employers without the user's explicit tap
- Application rate limit per user per 24h (quality over volume)

## Run locally
```bash
npm ci
cp .env.example .env   # fill NVIDIA_API_KEY, Meta WhatsApp, Adzuna, Razorpay keys
npm test               # offline eval suites, no keys needed
npm start
```

## Deploy
Railway with a persistent volume — see [DEPLOY.md](DEPLOY.md).
Critical: mount `/data`, set `BOT_DB_PATH=/data/bot.db` and
`UPLOAD_DIR=/data/resumes`, or redeploys wipe user state.

## Tests
`npm test` runs 13 offline suites (flow, matching persistence, payments,
checkout signatures, jobs/ATS normalization, P0 regressions). LLM-backed
agent evals in `test/` run individually with a live key.

## WhatsApp provider: Meta Cloud API (direct)
Set `MESSAGING_PROVIDER=meta` plus `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`,
`META_VERIFY_TOKEN`, `META_APP_SECRET` (see `.env.example`). In the Meta app:
WhatsApp → Configuration → Callback URL `https://<app>.up.railway.app/webhook`,
verify token = `META_VERIFY_TOKEN`, subscribe to `messages`. Kapso remains
available via `MESSAGING_PROVIDER=kapso`.

# Personal deployment (one person, Vercel + your own computer)

> **Status: nothing has been deployed.** This guide was written in a sandbox with no Vercel,
> Supabase, Redis or storage accounts and no way to reach them. Every step below is something you
> do. Do not treat the deployment as working until you have finished the
> [checks at the end](#check-that-it-works).

This is the short path for running the app for yourself only. The general guide is
[deployment.md](deployment.md); this one changes three things:

| Setting | Personal value | Effect |
| --- | --- | --- |
| `ALLOWED_EMAILS` | your email address (comma-separate more) | Only those addresses can sign up, sign in or use the API. Checked on the server, so a direct API call from anyone else gets `403`. |
| `BILLING_ENABLED` | `false` | No plans, prices or checkout. The Billing page, pricing section and every `/api/billing/*` route (including the webhook) are gone (`404`). You get one built-in plan with no clip, storage, project or export limits, 4K and captions on. |
| Processor | your own computer, Docker | Clips are only processed while that computer is on and online. |

If `ALLOWED_EMAILS` is empty the app lets anyone in. The production check warns about it.

## What you need

- A GitHub account (the code is pushed to your repository) and a Vercel account (Hobby is enough).
- A Supabase project (free) for sign-in.
- A managed PostgreSQL database, for example Neon (free tier).
- A managed Redis that your computer **and** Vercel can reach, for example Upstash. Use a `rediss://` URL, persistence on, eviction policy `noeviction`.
- An S3-compatible bucket, for example Cloudflare R2 (private bucket, key limited to it).
- A computer with Docker, 4+ CPU cores and enough free disk for the videos you process.
- Optional: transcription and language-model API keys. Without them you cut clips by hand.

## Steps

1. **Secrets.** `openssl rand -hex 32` twice: `CRON_SECRET` and `OPS_TOKEN`.
2. **Supabase.** Create the project. Sign up once with your own email through the app (or add the user in the Supabase dashboard). Then **disable new sign-ups** (Authentication → Sign In / Providers → "Allow new users to sign up" off). The app also refuses other addresses on its own. Set *Site URL* to your Vercel URL and add `https://<your-app>/auth/callback` and `https://<your-app>/auth/confirm` to the redirect URLs.
3. **Database.** From your computer, with `DATABASE_URL` and `DIRECT_DATABASE_URL` set: `pnpm install && pnpm db:deploy`.
4. **Storage.** With the `S3_*` variables set and `CORS_ALLOWED_ORIGINS=https://<your-app>`: `pnpm storage:setup`.
5. **Vercel.** Import the repository and leave the Root Directory at the repository root (the root `vercel.json` defines the `web` service only; the processor stays on your computer because a Vercel daemon does not fit the free plan, see [deployment.md](deployment.md#processor-on-vercel-daemon-optional-needs-a-paid-plan-in-practice)). Add the variables from `infrastructure/env/web.env.example`; the personal ones are already set in that file: `ALLOWED_EMAILS`, `BILLING_ENABLED=false`, `TRUST_PROXY=true`, `MAINTENANCE_IN_PROCESS=false`, `CRON_SECRET`. Leave all Paystack variables empty. Check the file first with `pnpm env:check-production path/to/filled-web.env`.
6. **Scheduler.** The root `vercel.json` runs the maintenance job once a day, which is the most the Hobby plan allows. Maintenance finishes stuck work and expires old uploads and exports, so a daily run is enough for one person. If you want it more often, call `GET /api/internal/maintenance` with `Authorization: Bearer $CRON_SECRET` from any free scheduler.
7. **Processor on your computer.** Follow [worker-setup.md](worker-setup.md) on your own machine: copy `infrastructure/env/processor.env.example` to `infrastructure/env/processor.env`, fill it in (same `REDIS_URL` and `S3_*` as the web app, plus AI keys if you have them), then:
   ```bash
   docker compose -f compose.production.yaml build
   docker run --rm --env-file infrastructure/env/processor.env clipping/processor:local python -m processor --check
   docker compose -f compose.production.yaml up -d
   ```
   It needs no inbound port and restarts with Docker. Stop it with `docker compose -f compose.production.yaml down` (it finishes or hands back the running job first; a handed-back job is picked up again about a minute after the next start).

## Check that it works

Do these against the real deployment, in order, and note anything that fails.

1. `https://<your-app>/api/health` answers `ok`; `…/api/health/ready` reports the database, Redis and storage as ready and the processor as alive. (The processor is "not running" whenever your computer is off. That is expected.)
2. Sign in with your allowed address. Sign up with a different address: it must be refused.
3. Upload a short video, wait for it to be ready, create a clip, render it, export it, download it.
4. `/dashboard/billing` returns a "not found" page, and the settings page shows no subscription.
5. Run the maintenance route once with the bearer secret and check it answers `200`.

## Limits of this setup

- Clips only process while your computer is on, awake and online.
- The browser uploads straight to your bucket; large files need the bucket's CORS rule from step 4.
- Free tiers have their own limits (database size, Redis commands, bucket storage). The app does not track them.
- Backups are yours to run: `infrastructure/backup/pg-backup.sh`, see [database-setup.md](database-setup.md).

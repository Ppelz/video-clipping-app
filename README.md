# Clipping

AI-assisted video clipping platform. **Current state: Phase 12, production deployment configuration (see [docs/deployment.md](docs/deployment.md)); nothing has been deployed or verified in a real environment, and it is not yet ready for launch ([docs/audit.md](docs/audit.md)).** Videos are
transcribed and ranked clip suggestions are made when you configure a transcription service and a
language model (see [docs/analysis.md](docs/analysis.md)). Without them, everything else works and
you cut clips by hand.

| Works now | Not built yet |
| --- | --- |
| Landing page with a local, in-browser trim demo | Real-Paystack verification, annual plans, proration ([docs/billing.md](docs/billing.md)) |
| Sign up, email verification, sign in, password reset, optional Google sign-in | Public API; a verified production deployment (the configuration exists, see [docs/deployment.md](docs/deployment.md)) |
| Resumable-in-page uploads straight to R2 / S3-compatible storage | Verified suggestion quality with real AI providers |
| Import from direct video links, Dropbox and Google Drive | Cancelling a running export, transitions between clips |
| Verification, metadata, thumbnail and preview images | Verified 4K output ([docs/exports.md](docs/exports.md)) |
| Timeline editor, edit list (JSON) and original download | |
| Transcription, visual analysis, ranked clip suggestions with scores, AI cost tracking | |
| Rendering each clip from the original as an MP4 (H.264, AAC) with thumbnail, checked before it is called ready | |
| Burned-in captions (7 presets, full customisation) and 9:16, 16:9, 1:1, 4:5 with face-following, centred, manual or blurred-background framing ([docs/captions.md](docs/captions.md)) | |
| Three plans (Free, Pro, Business) kept in the database; Paystack checkout, upgrades, downgrades, cancellation, renewals and failed payments by verified webhook; usage ledger and limits enforced on the server; billing dashboard ([docs/billing.md](docs/billing.md)) | |
| Export: chosen clips as one combined MP4 or one file each, 720p/1080p (4K when enabled), volume evening, progress, history, signed expiring downloads, retry and cleanup ([docs/exports.md](docs/exports.md)) | |

## Personal use

Set `ALLOWED_EMAILS` to restrict the installation to your own address and `BILLING_ENABLED=false` to remove plans and limits. See [docs/personal-deployment.md](docs/personal-deployment.md). Importing into Vercel: [docs/vercel-import.md](docs/vercel-import.md).

## Architecture

```
Browser ──> web (Next.js :3000) ──> PostgreSQL        (users, projects, clips)
   │             │      └─────────> Supabase Auth     (sessions)
   │             v
   │           Redis <──── jobs ──── processor (Python :8000) ──> FFmpeg / FFprobe
   │                                     │      └──> approved video links (https)
   └──── signed URLs ──> S3 / R2 <───────┘
```

```
apps/web          Next.js App Router, TypeScript, Tailwind CSS, shadcn/ui, Prisma
apps/processor    Python service: BullMQ worker, link imports, FFmpeg/FFprobe, health
packages/shared   Zod schemas, types and the web/processor contract
infrastructure    Redis and local storage config, Dockerfiles
docs              Architecture, ingestion and integration notes
compose.yaml      Local development stack
```

More detail: [ingestion](docs/ingestion.md), [architecture](docs/architecture.md),
[database](docs/database.md), [integrations](docs/integrations.md),
[analysis and scoring](docs/analysis.md), [clip rendering](docs/clipping.md),
[status and open checks](docs/status.md).

## Prerequisites

| Tool | Version | Needed for |
| --- | --- | --- |
| Node.js | 22.12 or newer | everything |
| pnpm | 10 (`npm install -g pnpm@10.28.0`) | everything |
| Docker with Compose v2 | recent | PostgreSQL, Redis and local storage, or the whole stack |
| Python | 3.12 or newer | running the processor on your machine |
| [uv](https://docs.astral.sh/uv/) | recent | running the processor on your machine |
| FFmpeg and FFprobe | 6 or newer | running the processor and its tests on your machine |

On Windows, run the processor in Docker or WSL.

## Install

```bash
pnpm bootstrap
```

This creates `.env` with random local passwords (it never overwrites an existing one), installs
Node and Python dependencies and generates the Prisma client. Run all commands from the
repository root.

## Start

### Option A: apps on your machine (recommended for development)

```bash
pnpm infra:up       # PostgreSQL, Redis and Garage storage in Docker; waits until healthy
pnpm db:deploy      # apply database migrations
pnpm storage:setup  # bucket CORS and expiry rules
pnpm dev          # web on :3000 and processor on :8000, with reload
```

### Option B: everything in Docker

```bash
node scripts/init-env.mjs     # only if you have no .env yet
docker compose up --build     # add -d to run in the background
```

The one-shot `migrate` service applies migrations before the web app starts, then exits. There is
no hot reload in this mode. This path needs only Node.js (to create `.env`) and Docker.

### Without Docker

Point `DATABASE_URL` and `REDIS_URL` in `.env` at your own PostgreSQL (16 or newer) and Redis
(6.2 or newer, `maxmemory-policy noeviction`), set the `S3_*` variables for R2 or another
S3-compatible service, then run `pnpm db:deploy`, `pnpm storage:setup` and `pnpm dev`.

### Upgrading from Phase 10

Back up the database, then `pnpm install && pnpm db:deploy` (migration `20261212000000_audit_indexes`:
five indexes, no data change) and restart the web app and the processor. New optional settings:
`RATE_LIMIT_ENABLED` and `TRUST_PROXY` (read the comment in `.env.example` before setting the
latter). Requests are now rate limited, pages carry a Content-Security-Policy, and file names with
slashes are refused. Browser tests live in `apps/web/e2e` (`pnpm --filter @clipping/web e2e`, see
its README).

### Upgrading from Phase 9

Back up the database, then `pnpm install && pnpm db:deploy` (migration `20261211000000_billing`:
renames the plan names `CREATOR` and `STUDIO` to `PRO` and `BUSINESS`, adds the `plans`,
`payments` and `billing_events` tables and seeds the three plans; no down migration) and restart
the web app. **Everyone is now on the plan their subscription row says, which is Free for
everyone who never paid, so Free limits apply at once.** To take payments, set the Paystack
variables and run `pnpm billing:sync-plans` ([docs/billing.md](docs/billing.md)).

### Upgrading from Phase 5

Back up the database, then `pnpm install && pnpm processor:sync && pnpm db:deploy` (one new
migration, `clip_renders`, which only adds a table) and restart the web app and the processor.
No new variable is required; the optional `RENDER_*` settings are in `.env.example`. Rendering
needs FFmpeg with libx264, which the processor already requires.

### Upgrading from Phase 4

Back up the database, then:

1. `pnpm install && pnpm processor:sync && pnpm db:deploy` (one new migration, `analysis`; it adds
   tables and columns and changes no existing data).
2. Optional: copy the AI variables from `.env.example` and fill in your providers (see
   [docs/analysis.md](docs/analysis.md#provider-setup)). Nothing is required; without them
   analysis stays off.
3. Restart the web app and the processor. Videos already in the app are not analyzed
   automatically; open a project and choose **Find clips**.

Auto-analysis (`ANALYSIS_AUTO=true`, the default) sends every newly verified video's audio, and a
few frames, to your configured AI providers, and costs money. Set it to `false` to analyze only
when someone asks.

### Upgrading from Phase 3

Back up the database, then:

1. Copy the new variables from `.env.example` into your `.env` (`S3_*`, `UPLOAD_EXPIRY_HOURS`,
   `GARAGE_RPC_SECRET`, `SCRATCH_DIR`, `GOOGLE_DRIVE_API_KEY`, `IMPORT_TIMEOUT_SECONDS`) and fill
   in every `__GENERATE_..__` value. With Garage, the access key is `GK` plus 24 hex characters,
   and the two secrets are 64 hex characters (`openssl rand -hex 12` / `32`). `MEDIA_ROOT`,
   `HOST_UID` and `HOST_GID` are no longer used.
2. `pnpm install && pnpm processor:sync && pnpm db:deploy`
3. `pnpm infra:up && pnpm storage:setup`
4. `pnpm --filter @clipping/web run storage:import` copies videos from `.data/media` into storage.
   Keep that folder until you have checked your projects.

## Check that it works

```bash
curl http://localhost:3000/api/health/ready
curl http://localhost:8000/health/ready
pnpm smoke
```

`pnpm smoke` needs a running stack. It runs the web app's own services against the real database,
queue and processor, using temporary users that it removes afterwards. It also creates and drops a
scratch database to test migrations, so use it on development setups only. With Option B, first run
`pnpm install && pnpm db:generate` on your machine.

| Endpoint | Meaning | Fails (503) when |
| --- | --- | --- |
| web `GET /api/health` | process is alive | never |
| web `GET /api/health/ready` | can serve requests | database or Redis is down |
| processor `GET /health` | process is alive | never |
| processor `GET /health/ready` | can process jobs | Redis, worker, FFmpeg, FFprobe or storage is down |

The web report also shows `storage`, `processor` and `auth`. They do not affect its status code: jobs wait
in the queue while the processor is away, so **read the `checks` object, not only the status**.

## Authentication (Supabase)

The app starts without Supabase, but the dashboard stays locked and the sign-in form is
disabled. To enable it:

1. Create a project at [supabase.com](https://supabase.com).
2. In the project's API settings, copy the project URL and the **publishable** key into
   `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` in `.env`. Never use the secret/service-role key.
3. Under Authentication > URL Configuration, set the Site URL to `http://localhost:3000` and add
   `http://localhost:3000/auth/callback**` to the redirect URLs. The `**` matters: the app adds a
   `?next=` query, used by sign-up confirmation, password reset and Google sign-in.
4. Restart the web app and create an account at `/signup`. If email confirmation is enabled, open
   the link in the same browser you signed up in. The same applies to password reset links.

### Email verification

With "Confirm email" on in Supabase, new accounts must open the emailed link before they can use
the app. The app also refuses any session whose email is unconfirmed. `/verify-email` sends a new
link.

The default links work only in the browser that started the request. To let people open them
anywhere, change the links in Supabase under Authentication > Email Templates:

```
Confirm signup:  {{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email
Reset password:  {{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=recovery
```

### Google sign-in (optional)

1. Create an OAuth client in Google Cloud and enable the Google provider in Supabase with its id
   and secret, following Supabase's Google guide. The secret stays in Supabase.
2. Set `AUTH_GOOGLE_ENABLED=true` in `.env` and restart the web app. The button then appears.

## Using it

1. **New project:** drop in an MP4, MOV, M4V, WEBM or MKV file, or paste a supported link. Keep
   the tab open during an upload; an import carries on without you.
2. The project page shows progress, then the video's details and preview images. With AI
   configured, the transcript and ranked **Clip suggestions** appear a few minutes later. Preview
   one, then **Add to my clips**, or **Analyze again** with your own length limits.
3. **Open editor:** add clips, drag the in and out points, order them, and pick the shape,
   framing and caption style, and check it with **Preview export**. Save before leaving.
4. **Rendered clips:** tick clips (or choose **Render clip** on a suggestion), pick a size, an
   optional length ceiling and whether to even out the volume, and the clip is cut from the
   original as its own MP4. Play it, download it, retry a failure or delete it.
5. **Export:** download the original video or the edit list. Joining clips into one video is not
   built.

Which links work, and why others do not: [docs/ingestion.md](docs/ingestion.md#link-import).

## Environment variables

All live in the root `.env`; [.env.example](.env.example) is the template. Both services
validate them at startup and refuse to run when one is invalid.

| Variable | Used by | Required | Notes |
| --- | --- | --- | --- |
| `DATABASE_URL` | web | yes | Compose builds its own for containers |
| `REDIS_URL` | web, processor | yes | Compose builds its own for containers |
| `APP_URL` | web | yes | Public origin, used in auth redirects |
| `PROCESSOR_URL` | web | yes | Used by the readiness check |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` | web | both or neither | Needed to sign in |
| `S3_ENDPOINT`, `S3_BUCKET` | web, processor | yes | R2 or S3-compatible storage |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | web, processor | yes | Server-side only |
| `S3_REGION` | web, processor | no | `auto` (R2); `garage` locally |
| `S3_FORCE_PATH_STYLE` | web, processor | no | `true` (default); `false` for AWS S3 |
| `S3_PUBLIC_ENDPOINT` | web | no | Only if browsers use a different storage address |
| `UPLOAD_EXPIRY_HOURS` | web | no | Unfinished uploads are removed after this, default `24` |
| `TRANSCRIPTION_BASE_URL`, `TRANSCRIPTION_API_KEY`, `TRANSCRIPTION_MODEL` | processor | all three, to enable analysis | OpenAI-compatible speech to text (Groq suggested) |
| `TRANSCRIPTION_CHUNK_SECONDS`, `TRANSCRIPTION_COST_PER_HOUR` | processor | no | `600`; price for cost display |
| `LLM_PROVIDER`, `LLM_API_KEY`, `LLM_MODEL`, `LLM_BASE_URL` | processor | key and model, to enable analysis | `anthropic` or `openai` (compatible); base URL for the latter |
| `LLM_INPUT_COST_PER_MTOK`, `LLM_OUTPUT_COST_PER_MTOK` | processor | no | Prices for cost display |
| `VISION_ENABLED`, `VISION_MODEL`, `VISION_MAX_FRAMES` | processor | no | `true`, same as `LLM_MODEL`, `24` |
| `AI_TIMEOUT_SECONDS` | processor | no | `600` |
| `ANALYSIS_AUTO` | web | no | Analyze finished videos automatically, default `true` |
| `ANALYSIS_MAX_MINUTES` | web | no | Longest video analyzed, default `180` |
| `CLIP_MIN_SECONDS`, `CLIP_MAX_SECONDS`, `CLIP_MAX_COUNT` | web | no | Default suggestion limits: `15`, `90`, `10` |
| `RENDER_BASE_TIMEOUT_SECONDS`, `RENDER_TIMEOUT_PER_CLIP_SECOND` | processor | no | Time allowed per clip: `120` plus `10` per second of clip |
| `RENDER_X264_PRESET`, `RENDER_CRF` | processor | no | `veryfast`, `20` |
| `GOOGLE_DRIVE_API_KEY` | processor | no | Enables Google Drive imports |
| `IMPORT_TIMEOUT_SECONDS` | processor | no | `3600` |
| `SCRATCH_DIR` | processor | no | Temporary files; system temp directory if empty |
| `MAX_UPLOAD_MB` | web | no | Largest upload, default `2048` |
| `AUTH_GOOGLE_ENABLED` | web | no | `true` or `false` (default) |
| `RATE_LIMIT_ENABLED` | web | no | `true` (default); off only for load tests |
| `TRUST_PROXY` | web | no | `true` only behind exactly one proxy that appends to `X-Forwarded-For` |
| `PAYSTACK_SECRET_KEY` | web | for billing | Server-side Paystack key; empty means no payments |
| `PAYSTACK_WEBHOOK_SECRET` | web | recommended | Webhook signing secret (`whsec_…`) |
| `PAYSTACK_BASE_URL` | web | no | `https://api.paystack.co` |
| `BILLING_GRACE_DAYS` | web | no | Days a paid plan survives a missed renewal, default `3` |
| `PROCESSOR_HOST`, `PROCESSOR_PORT` | processor | no | `127.0.0.1`, `8000` |
| `WORKER_CONCURRENCY` | processor | no | `2` |
| `FFPROBE_TIMEOUT_SECONDS`, `FFMPEG_TIMEOUT_SECONDS` | processor | no | `60`, `300` |
| `LOG_LEVEL` | processor | no | `INFO` |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT` | Compose | password yes | Keep in step with `DATABASE_URL` |
| `REDIS_PASSWORD`, `REDIS_PORT` | Compose | password yes | Keep in step with `REDIS_URL` |
| `S3_PORT`, `GARAGE_RPC_SECRET` | Compose | secret yes | Local storage service only |

## Commands

| Command | Does |
| --- | --- |
| `pnpm verify` | lint, type check, test and build everything |
| `pnpm lint` / `typecheck` / `test` / `build` | one step, all packages (Python included) |
| `pnpm smoke` | end-to-end test against a running stack |
| `pnpm db:migrate` | create and apply a migration after editing `schema.prisma` |
| `pnpm db:deploy` | apply existing migrations |
| `pnpm storage:setup` | set the bucket's CORS and expiry rules |
| `pnpm storage:orphans` | list (or with `--delete` remove) stored folders no project refers to |
| `pnpm env:check-production <file>` | check a filled-in production web env file |
| `pnpm infra:down` | stop containers, keeping data |

`pnpm verify` needs no running services. The processor tests require FFmpeg.

## Production

Guides: [deployment](docs/deployment.md), [environment variables](docs/environment.md),
[database](docs/database-setup.md), [worker](docs/worker-setup.md), [storage](docs/storage-setup.md),
[troubleshooting](docs/troubleshooting.md). Images: `infrastructure/docker/`. Production services:
`compose.production.yaml`. Env templates: `infrastructure/env/`. Backups: `infrastructure/backup/`.
Vercel (web service and cron): `vercel.json` at the repository root. CI (including building both images): `.github/workflows/ci.yml`.

## Troubleshooting

- **`password authentication failed`** after recreating `.env`: the PostgreSQL volume keeps the
  old password. `docker compose down -v` resets it and **deletes all local data**.
- **Port already in use:** change `POSTGRES_PORT` or `REDIS_PORT` (and the matching URL).
- **Uploads stop at "connection to storage dropped":** run `pnpm storage:setup`; the bucket's CORS
  rule must list the exact `APP_URL` origin. The browser must also be able to reach the storage
  address.
- **Storage `down`:** check the `S3_*` values; the region must match the service (`garage` locally).
- **Web exits with `Invalid environment configuration`:** the message names each bad variable.

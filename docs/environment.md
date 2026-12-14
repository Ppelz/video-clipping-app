# Environment variable reference

Every variable the web app and the processor read. Templates with sensible production values:
`infrastructure/env/web.env.example` and `infrastructure/env/processor.env.example`. A test
(`apps/web/test/unit/docs.test.ts`) fails if a variable the code reads is missing from this page.

Check a filled-in web file before deploying: `pnpm env:check-production infrastructure/env/web.env`.
Check the processor's: `docker run --rm --env-file infrastructure/env/processor.env <image> python -m processor --check`.
Both print names and reasons, never values.

An empty value means "unset" everywhere. **Secrets** (marked 🔒) go only in the host's secret store
(Vercel environment variables, a root-only env file), never in git, logs or the browser.

## Where each variable goes

| Set on | Variables |
| --- | --- |
| Web only | Supabase, Paystack, `APP_*`, `DATABASE_*`, `MAX_UPLOAD_MB`, `UPLOAD_EXPIRY_HOURS`, `ANALYSIS_*`, `CLIP_*`, `EXPORT_*` (links, retention), rate limit, maintenance, `OPS_TOKEN`, `CRON_SECRET` |
| Processor only | `WORKER_CONCURRENCY`, `HEAVY_JOB_CONCURRENCY`, `SHUTDOWN_GRACE_SECONDS`, timeouts, rendering, AI services, `SCRATCH_DIR`, `PROCESSOR_*` |
| Both (same value) | `REDIS_URL`, `S3_*`, `EXPORT_ALLOW_4K`, `LOG_FORMAT`, `LOG_LEVEL`, `ERROR_REPORTING_*`, `APP_RELEASE` |

The processor needs no database, Supabase or Paystack credentials and should not be given them.

## Web app

### Personal installation

| Variable | Default | Meaning |
| --- | --- | --- |
| `ALLOWED_EMAILS` | empty | Comma-separated addresses allowed to use the app (case-insensitive). Anyone else is refused by the server (pages, API, sign-in, sign-up, password reset and the email and Google return links) even if they hold a valid Supabase account. Empty: no restriction. A malformed entry stops the server from starting. Also turn sign-ups off in Supabase. |
| `BILLING_ENABLED` | `true` | `false` switches plans, limits, pricing, the billing page and all `/api/billing/*` routes (including the Paystack webhook) off: everyone allowed has no allowances. Set `false` for personal use; Paystack variables are then not needed. |

### Core

| Variable | Default | Meaning |
| --- | --- | --- |
| `APP_ENV` | `development` | `production` turns on the startup checks in `server/production-checks.ts`: the server **refuses to start** on a non-https `APP_URL`/`S3_ENDPOINT` for public hosts, a Redis URL with no password, `RATE_LIMIT_ENABLED=false`, or `MAINTENANCE_IN_PROCESS=false` without `CRON_SECRET`. Other findings are logged as warnings. |
| `APP_URL` | none (required) | Public origin, e.g. `https://app.example.com`. Used for auth email links, redirects and storage CORS. |
| `DATABASE_URL` 🔒 | none (required) | PostgreSQL connection string. Add `?sslmode=require` for managed databases. |
| `DIRECT_DATABASE_URL` 🔒 | empty | Used only by migrations, backups and the orphan sweeper. Set when `DATABASE_URL` is a transaction pooler. Read by `prisma.config.ts` and scripts, not by the running app. |
| `REDIS_URL` 🔒 | none (required) | `redis://` or `rediss://` (TLS). Holds the queue, rate limits, locks and processor heartbeats. The server must use the `noeviction` policy. |
| `PROCESSOR_URL` | empty | Optional address of the processor's health endpoints. When empty, the processor is judged by its Redis heartbeat, which is what to use when the processor is on a private network. |

### Database pool and logging

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_POOL_MAX` | `10` | Connections per server process (1 to 100). On Vercel each concurrent function instance has its own pool: use 2 to 5. |
| `DATABASE_POOL_IDLE_MS` | `30000` | Idle connections close after this long. |
| `DATABASE_STATEMENT_TIMEOUT_MS` | `30000` | Queries running longer are cancelled; `0` turns it off. |
| `LOG_FORMAT` | `text` | `json` writes one JSON object per line (production). |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`; case does not matter (the processor uses capitals). |
| `ERROR_REPORTING_DSN` 🔒 | empty | Sentry-compatible DSN (Sentry, GlitchTip, Bugsink). Empty turns reporting off. |
| `ERROR_REPORTING_ENVIRONMENT` | `production` | Label on reported errors. |
| `APP_RELEASE` | empty | Label on reported errors, e.g. the git commit. On Vercel `VERCEL_GIT_COMMIT_SHA` is used when empty. |

### Operations endpoints

| Variable | Default | Meaning |
| --- | --- | --- |
| `OPS_TOKEN` 🔒 | empty | 32+ random characters. Enables `GET /api/internal/queue` (send `Authorization: Bearer <token>`). Empty: the route answers 404. |
| `CRON_SECRET` 🔒 | empty | 32+ random characters. Enables `GET`/`POST /api/internal/maintenance`. Vercel Cron sends it automatically. Empty: the route answers 404. |
| `MAINTENANCE_IN_PROCESS` | `true` | `false` stops this process running maintenance itself (use on Vercel, with the cron call). |

### Storage

| Variable | Default | Meaning |
| --- | --- | --- |
| `S3_ENDPOINT` | none (required) | R2: `https://<account id>.r2.cloudflarestorage.com`. S3: `https://s3.<region>.amazonaws.com`. |
| `S3_PUBLIC_ENDPOINT` | empty | Only when browsers must use a different address than servers. |
| `S3_REGION` | `auto` | `auto` for R2; the bucket's region for S3. |
| `S3_BUCKET` | none (required) | Bucket name (3+ characters). |
| `S3_ACCESS_KEY_ID` 🔒 | none (required) | Key limited to this one bucket. |
| `S3_SECRET_ACCESS_KEY` 🔒 | none (required) | Matching secret. |
| `S3_FORCE_PATH_STYLE` | `true` | `false` for R2 and AWS S3; `true` for Garage/MinIO. |
| `CORS_ALLOWED_ORIGINS` | empty | Extra origins (comma separated) `pnpm storage:setup` lets upload to the bucket, besides `APP_URL`. Script only. |
| `UPLOAD_EXPIRY_HOURS` | `24` | Unfinished uploads older than this are removed. |
| `MAX_UPLOAD_MB` | `2048` | Largest accepted upload. |

### Authentication

| Variable | Default | Meaning |
| --- | --- | --- |
| `SUPABASE_URL` | empty | Supabase project URL. Set together with the next one, or neither (then nobody can sign in). |
| `SUPABASE_PUBLISHABLE_KEY` | empty | Supabase publishable (anon) key. |
| `AUTH_GOOGLE_ENABLED` | `false` | `true` after enabling Google in Supabase. |

### Billing

| Variable | Default | Meaning |
| --- | --- | --- |
| `PAYSTACK_SECRET_KEY` 🔒 | empty | `sk_live_…` in production. Empty: plans work, nobody can pay. |
| `PAYSTACK_WEBHOOK_SECRET` 🔒 | empty | Webhook signing secret if Paystack gives one; otherwise the secret key signs. |
| `PAYSTACK_BASE_URL` | `https://api.paystack.co` | Change only for a test double. |
| `BILLING_GRACE_DAYS` | `3` | Days a paid plan keeps working after a failed renewal. |

### Behaviour and limits

| Variable | Default | Meaning |
| --- | --- | --- |
| `ANALYSIS_AUTO` | `true` | Analyse finished videos automatically when AI services are configured. |
| `ANALYSIS_MAX_MINUTES` | `180` | Longer videos are not analysed. |
| `CLIP_MIN_SECONDS` / `CLIP_MAX_SECONDS` / `CLIP_MAX_COUNT` | `15` / `90` / `10` | Defaults for suggested clips. |
| `EXPORT_ALLOW_4K` | `false` | Must match the processor. |
| `EXPORT_DOWNLOAD_URL_SECONDS` | `600` | Lifetime of a signed download link. |
| `EXPORT_RETENTION_DAYS` | `30` | Finished export files are deleted after this many days. |
| `RATE_LIMIT_ENABLED` | `true` | Never `false` in production. |
| `TRUST_PROXY` | `false` | `true` on Vercel or behind exactly one trusted proxy that appends the caller's address to `X-Forwarded-For`. |

## Processor

| Variable | Default | Meaning |
| --- | --- | --- |
| `REDIS_URL` 🔒, `S3_*` | | Same as the web app. |
| `WORKER_CONCURRENCY` | `2` | Jobs at once (1 to 32). Size to CPU and memory. |
| `HEAVY_JOB_CONCURRENCY` | empty | Cap on simultaneous renders and exports (1 to 32). Empty: only `WORKER_CONCURRENCY` limits them. |
| `SHUTDOWN_GRACE_SECONDS` | `25` | On SIGTERM, how long running jobs may finish before being cancelled and retried (1 to 3600). Keep below the container stop timeout. |
| `SCRATCH_DIR` | system temp | Working space for videos. The image sets `/scratch` (a volume). |
| `PROCESSOR_HOST` / `PROCESSOR_PORT` | `127.0.0.1` / `8000` | Health server address. The image sets `0.0.0.0`. |
| `IMPORT_TIMEOUT_SECONDS` | `3600` | Longest an import may take. |
| `FFPROBE_TIMEOUT_SECONDS` / `FFMPEG_TIMEOUT_SECONDS` | `60` / `300` | Per-command limits. |
| `RENDER_BASE_TIMEOUT_SECONDS` / `RENDER_TIMEOUT_PER_CLIP_SECOND` | `120` / `10` | Render time allowed: base plus this per clip second. |
| `RENDER_X264_PRESET` / `RENDER_CRF` | `veryfast` / `20` | Speed and quality of H.264 output. |
| `EXPORT_ALLOW_4K` | `false` | Allow 4K output (needs a large machine). Must match the web app. |
| `CAPTION_FONT_DIRECTORY` | bundled fonts | Where caption fonts are loaded from. The image sets `/app/fonts`. |
| `PREVIEW_FRAMES` | `6` | Preview frames per video (0 to 12). |
| `GOOGLE_DRIVE_API_KEY` 🔒 | empty | Enables imports from shared Google Drive files. |
| `TRANSCRIPTION_BASE_URL` / `TRANSCRIPTION_MODEL` | empty | OpenAI-compatible `/audio/transcriptions` endpoint and model. Both needed. |
| `TRANSCRIPTION_API_KEY` 🔒 | empty | Its key. |
| `TRANSCRIPTION_CHUNK_SECONDS` | `600` | Audio piece length (30 to 1200). |
| `TRANSCRIPTION_COST_PER_HOUR` | empty | Price for cost display. |
| `LLM_PROVIDER` | `anthropic` | `anthropic` or `openai` (any compatible API). |
| `LLM_BASE_URL` / `LLM_MODEL` | empty | Endpoint (for `openai`) and model name. |
| `LLM_API_KEY` 🔒 | empty | Its key. |
| `LLM_INPUT_COST_PER_MTOK` / `LLM_OUTPUT_COST_PER_MTOK` | empty | Prices for cost display. |
| `VISION_ENABLED` / `VISION_MODEL` / `VISION_MAX_FRAMES` | `true` / empty / `24` | Frame analysis. |
| `AI_TIMEOUT_SECONDS` | `600` | Per AI request. |
| `LOG_FORMAT` / `LOG_LEVEL` | `text` / `INFO` | The image sets `json`. |
| `ERROR_REPORTING_DSN` 🔒 / `ERROR_REPORTING_ENVIRONMENT` / `APP_RELEASE` | | As on the web app. |

## Scripts and tooling only

| Variable | Used by | Meaning |
| --- | --- | --- |
| `DIRECT_DATABASE_URL` | migrations, backup, `storage:orphans` | See above. |
| `CORS_ALLOWED_ORIGINS` | `storage:setup` | See above. |
| `BACKUP_DIR`, `BACKUP_RETENTION_DAYS` | `pg-backup.sh` | Where dumps go (required) and how long they stay (default 14). |
| `ADMIN_DATABASE_URL` 🔒 | `pg-restore-test.sh` | A login that may create and drop a database. |
| `REGISTRY`, `IMAGE_TAG`, `PROCESSOR_CPUS`, `PROCESSOR_MEMORY`, `WEB_CPUS`, `WEB_MEMORY` | `compose.production.yaml` | Image names and resource limits. |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT`, `REDIS_PASSWORD`, `REDIS_PORT`, `S3_PORT`, `GARAGE_RPC_SECRET` | local `compose.yaml` | Local development services only. Not used in production. |
| `NODE_ENV`, `PORT`, `HOSTNAME`, `NEXT_TELEMETRY_DISABLED` | Next.js | Set by the image. |

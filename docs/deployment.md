# Production deployment guide

> **Status: nothing has been deployed.** The configuration here was written and checked in a
> sandbox that has no cloud accounts and cannot pull Docker base images. What was and was not
> verified is listed in [What has and has not been verified](#what-has-and-has-not-been-verified).
> Do not treat an environment as live until you have completed the [post-deploy checklist](#post-deploy-checklist)
> against it.

Running it for yourself only? See [personal-deployment.md](personal-deployment.md).

## Architecture

```
 Browser ──https──▶ Web app (Vercel, or a container behind a TLS proxy)
   │                    │  │  └──▶ Supabase Auth (sign-in)         Paystack ──webhook──▶ /api/billing/webhook
   │                    │  └─────▶ Managed PostgreSQL
   │                    └────────▶ Managed Redis ◀──────────┐
   └──signed URLs──▶ R2 / S3 ◀──────────────────────────────┼── Processor (Docker, worker host)
                                                            │     takes jobs from Redis, never receives requests
                                                            └── writes a heartbeat to Redis every 10 s
```

- The **processor is never called**. It pulls jobs from Redis and writes results to storage. It needs
  outbound access to Redis, the bucket and the AI providers, and no inbound port. The web app learns
  whether it is alive (and which AI services it has) from its Redis heartbeat, so the web app and
  the processor need no network path between them.
- Video bytes go **browser ⇄ bucket** with signed URLs; they never pass through the web app.
- Background maintenance (finishing stuck work, expiring uploads and exports, billing sweeps) runs
  in the web process when it stays up, or from a scheduler calling `/api/internal/maintenance`.

## Services that need your manual setup

| Service | You must do | Gives you |
| --- | --- | --- |
| Managed PostgreSQL (Neon, Supabase DB, RDS, Railway, …) | Create a database and a login; enable TLS and backups | `DATABASE_URL`, `DIRECT_DATABASE_URL` |
| Managed Redis (Upstash, Redis Cloud, ElastiCache, …) | Create an instance with password and TLS; **eviction policy `noeviction`**; persistence on | `REDIS_URL` (`rediss://`) |
| Cloudflare R2 or AWS S3 | Create a private bucket and a key limited to it | `S3_*` |
| Supabase project | Create it; set Site URL and redirect URLs; email templates; optional Google | `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` |
| Paystack | Business account; live keys; webhook URL; plans | `PAYSTACK_SECRET_KEY`, webhook URL |
| Transcription and LLM providers | Accounts and API keys | `TRANSCRIPTION_*`, `LLM_*` |
| Web host (Vercel) | Project, environment variables, domain | URL |
| Worker host (any machine or service that runs Docker) | Machine with CPU, memory and disk; Docker | processor running |
| Domain and DNS | Register; point the app name at the web host | `APP_URL` |
| Error monitoring (Sentry, GlitchTip, Bugsink) | Project and DSN | `ERROR_REPORTING_DSN` |
| Uptime monitoring | Monitors for the health URLs below | alerts |

## Order of operations

1. **Generate secrets**: `OPS_TOKEN` and `CRON_SECRET` (`openssl rand -hex 32`).
2. **Database**: follow [database-setup.md](database-setup.md). Run migrations once from a trusted machine or CI.
3. **Redis**: create it; confirm `noeviction`; keep the URL private.
4. **Storage**: follow [storage-setup.md](storage-setup.md). Run `pnpm storage:setup` (CORS and cleanup rules).
5. **Supabase**: see [Secure auth redirects](#secure-auth-redirects).
6. **Processor**: follow [worker-setup.md](worker-setup.md). Start it and confirm its heartbeat before the web app depends on it.
7. **Web app** on Vercel (below) or in a container.
8. **Domain, TLS, redirects, webhook**: see the sections below.
9. **Run the post-deploy checklist.**

## Web app on Vercel

1. Import the repository with the **Root Directory left at the repository root**. The root `vercel.json` declares the project as [Vercel Services](https://vercel.com/docs/services): a `web` service (`apps/web`, Next.js, with its install and build commands), a catch-all rewrite that makes `web` the only public surface, and the maintenance cron. The processor is **not** in the file: it runs on your own machine by default (below). The app uses `packages/shared`, which sits outside `apps/web`, so building from the repository root is what makes it available.
2. Add the variables from `infrastructure/env/web.env.example` (Production scope). Required in addition to the basics on Vercel: `TRUST_PROXY=true`, `MAINTENANCE_IN_PROCESS=false`, `CRON_SECRET`, `DATABASE_POOL_MAX=3` (or the number your database allows divided by expected concurrent instances), `PROCESSOR_URL` empty.
3. Check them first: `pnpm env:check-production <file>` on a copy of those values.
4. Deploy. Migrations are **not** run by the build; run them separately (step 2 above) before promoting a release that needs them.
5. **Maintenance on Vercel.** Serverless functions do not stay running, so `vercel.json` declares a cron calling `/api/internal/maintenance`. It is set to **once a day** because Vercel's free (Hobby) plan accepts nothing more frequent and rejects the deployment otherwise. That daily run is only a safety net. For production, call it **every minute**, either by changing the schedule to `* * * * *` on a plan that allows it, or with any external scheduler (the worker host's crontab works):
   `* * * * * curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://app.example.com/api/internal/maintenance`
   Without frequent calls, unfinished uploads, expired exports and billing renewals are processed late, and stuck projects advance only when somebody opens them. Overlapping calls are harmless (a Redis lock admits one).
6. Function limits: uploads go straight to storage, so request size limits do not apply to video. The maintenance route asks for 60 s (`maxDuration`, the largest value every plan allows); it works in batches, so the next call continues what is left.
7. Node: `apps/web/package.json` pins `engines.node` to `22.x`, which is the version the app is tested on.

### Processor on Vercel (daemon, optional, needs a paid plan in practice)

The processor is a queue worker, so on Vercel it would be a `daemon` (not a `service`, which only runs request handlers). It is left out of `vercel.json` because a daemon that runs all month does not fit the free plan: **Hobby** gives the whole team 5 Active CPU-hours and 420 GB-hours of Provisioned Memory per month, and one 2 GiB instance running all month uses about 1,440 GB-hours, so Vercel would stop it after about 9 days (1 GiB: about 17 days). Run it on your own machine ([worker-setup.md](worker-setup.md)) or add the block below on Pro:

```json
"daemons": {
  "processor": {
    "root": "apps/processor",
    "entrypoint": "Dockerfile",
    "instances": { "iad1": 1 },
    "resources": { "requests": { "memory": "2Gi" } },
    "terminationGracePeriodSeconds": 120,
    "livenessProbe": {
      "httpGet": { "port": 8000, "path": "/health" },
      "initialDelaySeconds": 20, "periodSeconds": 15, "timeoutSeconds": 4, "failureThreshold": 4
    }
  }
}
```

- Vercel builds `apps/processor/Dockerfile` (context `apps/processor`), restarts instances that exit or fail the liveness probe, and sends `SIGTERM` on each rollout; `terminationGracePeriodSeconds` must stay above `SHUTDOWN_GRACE_SECONDS`.
- There is **no binding**: the web app does not call the processor. They meet through Redis (jobs and the processor's heartbeat). Leave `PROCESSOR_URL` empty.
- A daemon receives the project's environment variables, so add the processor's variables to the same Vercel project. Daemons run in production only, have no persistent disk, and are in public beta. Pick the region (`iad1` above is a placeholder) next to your database, Redis and bucket.

### Web app in a container instead

`docker compose -f compose.production.yaml --profile web up -d` runs the web image with `restart: unless-stopped`. Put a TLS-terminating reverse proxy (Caddy, nginx, a cloud load balancer) in front, set `TRUST_PROXY=true` only if exactly one proxy appends the caller's address, and keep `MAINTENANCE_IN_PROCESS=true`.

## Domain and CORS

- **API**: the web app's API is called only by its own pages on the same origin. It sends no CORS headers, so browsers refuse cross-origin calls to it. This is intended; do not add `Access-Control-Allow-Origin`.
- **Canonical domain**: pick one host (`app.example.com`) and make `APP_URL` exactly that. Redirect aliases (`www`, apex) to it at the DNS/host level. Cookies, auth links and the Content-Security-Policy all follow `APP_URL`.
- **Storage CORS** is what lets browsers upload to and play from the bucket. `pnpm storage:setup` sets it for `APP_URL`'s origin plus `CORS_ALLOWED_ORIGINS`; methods `GET, HEAD, PUT`, header `ETag` exposed. Verify in [storage-setup.md](storage-setup.md).
- **TLS**: Vercel issues certificates for custom domains. On https the app sends `Strict-Transport-Security: max-age=31536000; includeSubDomains`, so **every subdomain of your domain must serve https** once users have visited. Do not submit the domain to the HSTS preload list until you are sure of that.
- The Content-Security-Policy allows the app's own origin, the storage origin (`S3_PUBLIC_ENDPOINT` or `S3_ENDPOINT`) and the Supabase origin. A custom storage domain therefore must be set in `S3_PUBLIC_ENDPOINT`.

## Secure auth redirects

In the Supabase dashboard, **Authentication → URL Configuration**:

- **Site URL**: `APP_URL` (e.g. `https://app.example.com`).
- **Redirect URLs** (an exact allow-list, no wildcards, no preview-deployment patterns in production):
  `https://app.example.com/auth/callback` and `https://app.example.com/auth/confirm`.
- The app builds every redirect from `APP_URL`, never from a request header, so a forged `Host` cannot redirect users elsewhere.
- **Email templates**: links must return to the callback above (see [integrations.md](integrations.md)). Configure custom SMTP before launch; Supabase's built-in sender is heavily rate-limited and meant for testing.
- **Google sign-in** (optional): enable the provider in Supabase, put the OAuth client in Google Cloud with redirect URI `https://<project ref>.supabase.co/auth/v1/callback`, then set `AUTH_GOOGLE_ENABLED=true`.

## Payment webhooks

- Paystack dashboard → Settings → API Keys & Webhooks: set **Live webhook URL** to `https://app.example.com/api/billing/webhook` (and the test URL for a staging deployment).
- Requests are accepted only with a valid HMAC-SHA512 signature (`PAYSTACK_WEBHOOK_SECRET`, or the secret key when Paystack gives no separate secret). The route is outside the auth proxy, capped at 1 MB and rate limited; a 4xx response makes Paystack retry.
- Create the plans once: `pnpm billing:sync-plans` against the production database with live keys. See [billing.md](billing.md).
- Verify with Paystack **test mode** on a staging deployment first: pay with a test card, confirm the subscription activates, and watch for the event in the logs. Do not switch to live keys until that works.

## Logging, error monitoring and alerts

- **Logs**: set `LOG_FORMAT=json` on both services. One JSON object per line (`time`, `level`, `service`, `component`, `message`, `error`). Vercel keeps them in its log drain; container logs rotate at 5 × 20 MB by default (`compose.production.yaml`); ship them to your log platform.
- **Error monitoring**: set `ERROR_REPORTING_DSN` on both services. Errors are sent in the Sentry envelope format (compatible with Sentry, GlitchTip, Bugsink) with query strings, URL credentials and bearer tokens removed; request bodies, headers, cookies and job payloads are never sent. Repeated identical errors are sent once a minute. On Vercel an error report may be lost if the function freezes right after responding; the log line remains.
- **Health URLs to monitor**:

  | URL | Meaning | Alert when |
  | --- | --- | --- |
  | `GET /api/health` | web process is up | not 200 |
  | `GET /api/health/ready` | database and Redis reachable; also reports storage, processor, auth | 503 for 2+ minutes |
  | `GET /api/internal/queue` (Bearer `OPS_TOKEN`) | queue depth, failed jobs, live processors | 503 (no processor alive), `oldestWaitingSeconds` above 600, `failed` rising |
  | processor `GET /health` / `/health/ready` | on the worker host only | container unhealthy |

- Queue example: `curl -s -H "Authorization: Bearer $OPS_TOKEN" https://app.example.com/api/internal/queue | jq`.
- **Failed-job monitoring**: failed jobs stay in Redis for 7 days (completed for 24 h) and appear in `recentFailures` with a redacted reason and no job data. Each failed attempt is also logged and reported.

## Automatic restarts

| Component | Policy |
| --- | --- |
| Processor container | `restart: unless-stopped`; the worker also restarts itself after 5 s if its queue loop dies; `tini` as PID 1; Docker `HEALTHCHECK` on `/health` |
| Web container | `restart: unless-stopped`; Docker `HEALTHCHECK` on `/api/health` |
| Web on Vercel | managed by Vercel |
| Uncaught exception in web | reported, then the process exits so the host restarts it |
| Docker daemon on the host | `systemctl enable docker` so containers return after a reboot |

A container marked `unhealthy` is **not** restarted by plain Docker or Compose. If you run under an orchestrator that restarts on failed health checks, point it at the liveness URL (`/health`), not readiness.

## Migrations and rollback

Migrations are forward-only (`prisma migrate deploy`); there are no down migrations. Before a release that adds a migration: take a backup ([database-setup.md](database-setup.md)), run the migration, then deploy the code. Migrations in this repository add columns, tables and indexes and do not drop data. To roll back code, redeploy the previous version (the old code runs on the newer schema as long as the migration was additive); to roll back data, restore the backup.

## Post-deploy checklist

Complete every item, in this order, against the real environment. Record the result of each.

1. `curl -fsS https://app.example.com/api/health` → 200.
2. `curl -s https://app.example.com/api/health/ready | jq` → `"status":"ok"` with `database`, `redis`, `storage`, `processor`, `auth` all `up`.
3. `curl -s -H "Authorization: Bearer $OPS_TOKEN" https://app.example.com/api/internal/queue | jq` → `"status":"ok"` and one processor listed with `workerRunning: true`.
4. Sign up with a real email; the confirmation link opens `https://app.example.com/auth/callback`; you land signed in.
5. Upload a small video from a browser; it reaches `READY` (proves bucket CORS, signed URLs, queue, processor, FFmpeg).
6. If AI keys are set: analyse it; clips are suggested.
7. Render a preview and export a clip; download works.
8. Paystack test mode: subscribe, see the plan change; check the webhook arrived (log line) and a replay is ignored.
9. `curl -I https://app.example.com` shows `Strict-Transport-Security` and a `Content-Security-Policy` with a nonce.
10. Throw a test error (or use your monitor's "send test event") and see it in the error monitor.
11. Stop the processor container: within about 30 seconds (immediately for a clean stop) `/api/health/ready` reports `processor: down` and the queue endpoint returns 503; start it and both recover. A job running at the moment is retried, not lost.
12. Run a backup and a restore test ([database-setup.md](database-setup.md)).
13. Confirm the maintenance call runs: `curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://app.example.com/api/internal/maintenance` → `{"ok":true,"ran":true|false}`, and the scheduler shows success.

## What has and has not been verified

Verified in the development sandbox (real PostgreSQL, Redis, S3-compatible storage, FFmpeg, local processes):
production web build; processor tests; graceful shutdown with a running job (drains within the grace period, otherwise cancels, and a fresh worker completes the job about a minute later); concurrency limit on renders; processor heartbeat and health/capabilities through Redis without any web-to-processor network path; queue report with a real failed job; maintenance endpoint authentication and locking; backup, checksum, pruning and a real restore into a throwaway database; storage orphan sweeper; environment checks; error reporter against a local stand-in server; `docker compose config` for the production file.

**Not verified**: building or running either Docker image (the sandbox cannot pull base images; the CI workflow builds and starts both on a GitHub runner, which has not run); Vercel deployment and its cron; any real Supabase, Paystack, Google, R2/S3, managed PostgreSQL or Redis, Sentry or AI provider; TLS to the database or Redis; PgBouncer/pooler behaviour; load or multi-instance behaviour; the processor's behaviour on a worker host's real CPU and disk.

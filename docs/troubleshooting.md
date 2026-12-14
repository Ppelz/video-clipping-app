# Troubleshooting guide

Start with the three checks that locate most problems:

```bash
curl -s https://app.example.com/api/health/ready | jq                                  # database, redis, storage, processor, auth
curl -s -H "Authorization: Bearer $OPS_TOKEN" https://app.example.com/api/internal/queue | jq   # queue, failures, live workers
docker compose -f compose.production.yaml logs --tail=200 processor                    # worker host (JSON lines)
```

`/api/health/ready` returns 503 only when the **database or Redis** is down. `storage`, `processor`
and `auth` are reported as `down` without failing readiness, because restarting the web app would
not repair them.

## The web app

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| Server exits at start with `Invalid environment configuration` | A variable is missing or malformed (names are listed, values never) | Fix it; run `pnpm env:check-production <file>` before deploying |
| Server exits with `[config] … Refusing to start` | `APP_ENV=production` and a hard check failed: non-https `APP_URL` or `S3_ENDPOINT`, Redis without a password, `RATE_LIMIT_ENABLED=false`, or `MAINTENANCE_IN_PROCESS=false` without `CRON_SECRET` | Fix the setting named in the log line |
| `database: down` | Wrong `DATABASE_URL`, TLS required, database paused, or connections exhausted | Check the log line `[health] database check failed`; add `?sslmode=require`; see "Too many connections" |
| "too many connections" / timeouts under load | `DATABASE_POOL_MAX × instances` exceeds the database limit | Lower `DATABASE_POOL_MAX` (2 to 5 on Vercel), use the pooled address, raise the database limit |
| `redis: down` | Wrong URL/password, `redis://` against a TLS-only server, firewall | Use `rediss://`; test with `redis-cli --tls -u "$REDIS_URL" ping` |
| Everyone shares one rate limit / sudden 429s | Behind Vercel or a proxy with `TRUST_PROXY=false`, so all anonymous callers share one bucket | Set `TRUST_PROXY=true` when exactly one trusted proxy sets `X-Forwarded-For` |
| 429 for a signed-in user | Genuine rate limit; the response has `Retry-After` | Slow the client; limits are in `server/rate-limit.ts` |
| Sign-in email link opens an error or the wrong site | Supabase Site URL or Redirect URLs do not match `APP_URL` | See "Secure auth redirects" in [deployment.md](deployment.md); the allow-list needs the exact `/auth/callback` and `/auth/confirm` URLs |
| Nobody can sign in, `auth: not_configured` | `SUPABASE_URL`/`SUPABASE_PUBLISHABLE_KEY` empty | Set both |
| Confirmation emails do not arrive | Supabase's built-in email is rate limited | Configure custom SMTP in Supabase |
| Uploads/exports/billing renewals never advance on Vercel | Maintenance is not being called | Check the cron ran (Vercel dashboard) or your scheduler; call `/api/internal/maintenance` by hand with `CRON_SECRET` |
| `/api/internal/queue` or `/maintenance` answers 404 | `OPS_TOKEN` / `CRON_SECRET` is not set on that deployment | Set it (32+ characters) and redeploy |
| Same routes answer 401 | Wrong or missing `Authorization: Bearer …` | Use the exact value; no quotes or trailing spaces |
| Errors missing from the error monitor | DSN empty or malformed (a stderr line `[error-reporting] disabled` says so), network blocked, or the function froze before sending on Vercel | Check the DSN; look for `[error-reporting] report not delivered`; the log line is the fallback |

## Uploads and storage

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| Browser upload fails with a CORS error | Bucket CORS missing or for a different origin | Run `pnpm storage:setup` with the right `APP_URL`/`CORS_ALLOWED_ORIGINS`; verify with the curl in [storage-setup.md](storage-setup.md) |
| Upload stalls at the last step, "no ETag" | CORS does not expose `ETag` | Re-run `storage:setup` (it sets `ExposeHeaders: ETag`) |
| `SignatureDoesNotMatch` / 403 on signed URLs | Wrong keys, wrong `S3_REGION`, `S3_FORCE_PATH_STYLE` mismatch, or the server clock is far off | R2: region `auto`, path style `false`; check the system time |
| Videos will not play in the page | CSP blocks the storage host | `S3_PUBLIC_ENDPOINT` must be the address the browser uses |
| `storage: down` in readiness | Keys cannot reach the bucket | Test with the same key using `aws s3 ls --endpoint-url …` |
| Bucket grows with unreferenced folders | A crash during deletion | `pnpm storage:orphans`, then `--delete` |

## Jobs and the worker

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| Projects stay `PROCESSING`; queue `waiting` grows; `processors: []` | Processor not running, or cannot reach Redis | On the worker host: `docker compose ps`, `logs processor`; check `REDIS_URL` on **both** sides is the same instance |
| `processor: down` right after a deploy | Heartbeat not written yet (10 s interval) or Redis differs between web and processor | Wait 15 s; compare the Redis host in both env files |
| Queue endpoint 503, `processors` empty, but the container is `healthy` | `healthy` is liveness only; the worker loop may be down or Redis unreachable | `docker compose logs processor` for `Worker stopped with an error`; `/health/ready` inside the container |
| Jobs fail, `recentFailures` shows `Invalid job payload` | Web and processor are on different releases | Deploy both from the same release |
| `invalid_video: …` | The file is corrupt, truncated or unsupported | Expected; the project shows a failure with a clear reason |
| Jobs fail with `timed out` | `FFMPEG_TIMEOUT_SECONDS` / render timeouts too low for the machine | Raise them, or lower `WORKER_CONCURRENCY` so each job gets more CPU |
| Container restarts, `OOMKilled` in `docker inspect` | Memory limit too small for the concurrency | Lower `WORKER_CONCURRENCY`/`HEAVY_JOB_CONCURRENCY` or raise `PROCESSOR_MEMORY` |
| `No space left on device` in the processor | `/scratch` full | Add disk or lower concurrency; leftover folders older than 2× `IMPORT_TIMEOUT_SECONDS` are removed on restart |
| A long job failed after several deploys/restarts | It stalled twice (BullMQ allows one stall recovery) | Deploy while the queue is quiet; raise `SHUTDOWN_GRACE_SECONDS` and the stop timeout |
| Shutdown takes too long | A job outlasts `SHUTDOWN_GRACE_SECONDS`; it is cancelled after that and retried | Expected; lower the grace period for faster deploys, accepting more retries |
| Analysis says AI is not configured | No worker is running, or the processor has no `TRANSCRIPTION_*`/`LLM_*` | Check the `capabilities` in the queue endpoint's `processors[].capabilities` |
| Analysis or transcription fails with a provider error | Key invalid, quota, or model name wrong | Read the redacted reason in `recentFailures`; check the provider dashboard |
| Everything stopped after a Redis restart | Redis had no persistence or evicted keys | Persistence on, `noeviction`; see [database-setup.md](database-setup.md) "Redis" |

## Payments

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| Paystack shows webhook deliveries failing with 401 | Signature mismatch: wrong `PAYSTACK_WEBHOOK_SECRET`/`PAYSTACK_SECRET_KEY`, or test vs live keys mixed | Use keys from the same mode as the webhook URL |
| 400 "Not a webhook event" | Body was altered by a proxy, or someone else is calling the URL | Ensure nothing rewrites the body |
| 500 "Could not be applied" | The event could not be processed (the failure is recorded and logged) | Paystack retries; read the `[billing]` log line |
| 413 | Body over 1 MB | Not a Paystack event |
| Payment succeeded, plan not changed | Webhook not delivered (URL wrong, deployment protection on) | Check the delivery log in Paystack; the verify step on return from checkout also applies the payment; replays are ignored by event key |
| "Payments are not set up" on the billing page | `PAYSTACK_SECRET_KEY` empty | Set it |

Vercel Deployment Protection (password or Vercel Auth) on a deployment blocks Paystack's webhook:
turn it off for the production domain, or the webhook will fail at Vercel's door before reaching the app.

## Deploys and migrations

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| `prisma migrate deploy` hangs | Another migration is running (advisory lock) or you are behind a transaction pooler | Wait or stop the other run; use `DIRECT_DATABASE_URL` |
| Migration fails midway | Provider limits, permissions, or a data conflict | Read the error; restore from backup if the database is half-changed; migrations are not rolled back automatically |
| `Can't reach database server` from the migrate job | Network allow-list, TLS parameter, wrong host | Run from a machine on the allow-list; add `sslmode=require` |
| Every page is a 503 that lists settings (or, on an older build, `500 MIDDLEWARE_INVOCATION_FAILED`) | A required environment variable is missing or malformed, or with `APP_ENV=production` a safety check failed (for example `MAINTENANCE_IN_PROCESS=false` without `CRON_SECRET`, or `APP_URL` not `https://`) | The page text and the function logs name each setting (never its value). Fix them in the Vercel project's Environment Variables, apply to **Production**, and redeploy: variables only reach new deployments. Check a copy first with `pnpm env:check-production`. API and auth routes are not gated: with a broken configuration they fail with a logged error |
| Vercel build fails at `prisma generate` | Missing engine download access or wrong root directory | Leave the project's Root Directory at the repository root and let the root `vercel.json` define the `web` service (the app needs `packages/shared`) |
| `docker build` fails | See the CI log; first builds of these images happen on the CI runner | Fix the Dockerfile step named in the error |

## Backups

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| `pg_dump: error: server version … pg_dump version …` | Client older than the server | Install a newer `postgresql-client` |
| Backup fails behind a pooler | `pg_dump` needs a direct connection | Set `DIRECT_DATABASE_URL` |
| `pg-restore-test.sh` cannot create the database | The admin login lacks CREATEDB | Use a login that can, on a non-production server |

## Collecting information for a bug report

Redacted JSON log lines for the failing request or job (`job_id`), the queue report, the readiness
report, the release (`APP_RELEASE`), and what changed last. Do not include env files or tokens.

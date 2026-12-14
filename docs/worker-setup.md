# Worker setup guide

The worker is the **processor** service: a Python process that takes jobs (import, process, analyse,
render, export) from the Redis queue `media-processing`, runs FFmpeg and the AI calls, and writes
results to storage. It also serves a tiny health server. It needs **outbound** access to Redis, the
bucket and the AI providers, and **no inbound** traffic.

## Host requirements

- Linux with Docker (any VPS, bare metal, or a container service that supports long-running
  containers and a stop timeout above 2 minutes). Serverless platforms with short time limits do not fit.
- CPU is the main cost. A render uses about one core while FFmpeg runs; `WORKER_CONCURRENCY` should
  not exceed the cores you can spare. Start with 2 on a 2-vCPU / 4 GB machine (the compose defaults).
- Disk for `/scratch`: each running job holds its source video plus intermediates. As a planning
  rule (an estimate, not a measurement) allow 3× your largest allowed upload (`MAX_UPLOAD_MB`) per
  concurrent job, plus headroom. Orphaned job folders older than twice `IMPORT_TIMEOUT_SECONDS` are
  removed at startup.
- Network: outbound `rediss://` to Redis, https to the bucket, the transcription provider and the LLM provider.

## Install

```bash
git clone <repo> /opt/clipping && cd /opt/clipping
cp infrastructure/env/processor.env.example infrastructure/env/processor.env
chmod 600 infrastructure/env/processor.env     # then fill it in; see environment.md
docker compose -f compose.production.yaml build
docker run --rm --env-file infrastructure/env/processor.env clipping/processor:local python -m processor --check
docker compose -f compose.production.yaml up -d
docker compose -f compose.production.yaml logs -f processor
```

Prefer building in CI and pulling a tagged image (`REGISTRY`, `IMAGE_TAG`), so the worker host
never needs the source or build tools. Enable Docker at boot: `sudo systemctl enable docker`.

The image: Python 3.13, FFmpeg/FFprobe from the Debian package, the locked Python dependencies, the
bundled caption fonts, `tini` as PID 1, a non-root user (uid 1000), `/scratch` as a volume. It sets
`LOG_FORMAT=json`.

## Concurrency limits

| Setting | Effect |
| --- | --- |
| `WORKER_CONCURRENCY` | Jobs running at once on this process, all types. Default 2. |
| `HEAVY_JOB_CONCURRENCY` | Of those, at most this many renders/exports at once. A job waiting for this limit still occupies one slot, so keep it ≤ `WORKER_CONCURRENCY`. Set 1 on a small machine so one render cannot starve other work. |
| Container `cpus` / `memory` (`PROCESSOR_CPUS`, `PROCESSOR_MEMORY`) | Hard ceiling from Docker. A render killed for memory is retried like any failure. |
| Per-user limits | Plans cap usage per user on the web side (see [billing.md](billing.md)); the web rate limiter caps request rates. |

To add capacity, run another worker host (or `docker compose up -d --scale processor=2`) with the
**same** env file: workers share the queue, each writes its own heartbeat, and all must use the same
AI configuration (the web app reads capabilities from whichever running worker it sees first).

## Graceful shutdown

On `docker stop`/`compose down`/deploy, Docker sends SIGTERM:

1. The worker stops taking new jobs, and the heartbeat key is deleted (the web app sees the worker leave at once).
2. Running jobs may finish for up to `SHUTDOWN_GRACE_SECONDS` (template: 90).
3. Jobs still running after that are cancelled (FFmpeg is killed). They lose their lock; BullMQ's
   stalled-job check (lock 30 s, check every 30 s) returns them to the queue and a worker runs them
   again as the next attempt. Measured in the tests: a cancelled job was completed by a new worker
   about 60 seconds after the old one stopped.
4. A job that stalls **twice** (`maxStalledCount` 1) is failed instead of retried. Repeatedly
   restarting workers during one long job can therefore fail it; deploy when the queue is quiet if you can.

`stop_grace_period` in `compose.production.yaml` is 120 s. **Keep it larger than
`SHUTDOWN_GRACE_SECONDS`**, or Docker will kill the process mid-drain (the job is then recovered by
the same stalled-job rule, only later). Most renders finish within the grace period; imports of very
large files may not.

## Retry policies

Set when jobs are created (web app) and applied by BullMQ:

| Job | Attempts | Backoff (exponential) |
| --- | --- | --- |
| import | 4 | 30 s, 60 s, 120 s |
| analyse | 4 | 30 s, 60 s, 120 s |
| render (preview) | 3 | 5 s, 10 s |
| export | 3 | 5 s, 10 s |
| process (and default) | 3 | 2 s, 4 s |

Errors that cannot succeed on retry (bad payload, invalid or unsupported video, a provider refusing
the request permanently) fail the job at once without using the remaining attempts. When attempts
run out, the job stays in the `failed` set for 7 days, the project shows its failure state, and the
error is reported. Completed jobs are kept for 24 hours (at most 1000).

## Monitoring the worker

- **Heartbeat**: every 10 s each worker writes `clipping:processor:heartbeat:<id>` to Redis with a
  30 s expiry (worker state, active jobs, concurrency, release, AI capabilities). The web app's
  `/api/health/ready` (`processor`) and `/api/internal/queue` use it.
- **Queue**: `curl -H "Authorization: Bearer $OPS_TOKEN" https://app.example.com/api/internal/queue`
  returns counts (`waiting`, `active`, `delayed`, `failed`, `completed`), `oldestWaitingSeconds`,
  live `processors`, and `recentFailures` (job name, attempts, time, redacted reason; never payloads).
  Suggested alerts: HTTP 503; `oldestWaitingSeconds` > 600; `failed` growing; `active` equal to the
  total concurrency for a long time.
- **Container**: `docker ps` shows `healthy`/`unhealthy` (liveness); `docker compose logs processor`
  is JSON lines. Job lines carry `job_id`, `job_name`, `attempt`.
- **Errors**: with `ERROR_REPORTING_DSN`, every logged error (including each failed attempt) reaches the error monitor.

## Restart behaviour

- Container: `restart: unless-stopped`.
- Inside the process: if the queue loop stops, it is rebuilt after 5 s.
- Redis down: the worker keeps retrying; readiness reports `redis: down` and jobs resume when it returns.
- Host reboot: Docker starts the container again; jobs that were running are recovered as described above.

## Updating

Build or pull the new image, then `docker compose -f compose.production.yaml up -d processor`
(Compose stops the old container with the graceful sequence above). Run web migrations first when a
release changes the database. Job payload formats are shared with the web app (`packages/shared`):
deploy web and processor from the same release, and avoid long gaps between them.

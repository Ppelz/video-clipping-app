# Architecture

## Services

| Service | Owns | Does not |
| --- | --- | --- |
| web | HTTP, auth, database, signed URLs, upload checks, queueing jobs | carry video bytes or run FFmpeg |
| processor | link downloads and media work | read the database or serve users |
| PostgreSQL | durable application state | |
| Redis | job queue and job results | serve as the system of record |
| S3 / R2 | videos and images | allow public access |

## Production topology

The processor is never called: it pulls jobs from Redis and writes a heartbeat key there (worker
state, active jobs, AI capabilities), which the web app reads for health, queue monitoring and
analysis availability. Web and processor therefore need no network path to each other, so the web
app can run on Vercel and the processor on a private worker host. See [deployment.md](deployment.md).

## Ingestion

Described in [ingestion.md](ingestion.md). In short: uploads and imports are verified in storage
before processing; there is no listener process; a project is brought up to date when viewed and
by a periodic maintenance run. Job ids are deterministic (`import-{projectId}-{attempt}`,
`process-{projectId}-{attempt}`), so repeated checks do not duplicate work.

Saving clips replaces a composition's ordered list in one transaction and checks its `version`, so
an editor with stale data gets a conflict instead of overwriting newer changes. The data model,
ownership rules and deletion behaviour are in [database.md](database.md).

## Job flow

1. The web app validates a payload with the schema in `packages/shared` and adds it to the
   `media-processing` queue.
2. The processor's BullMQ worker takes the job and validates the payload again.
3. The handler runs FFprobe or FFmpeg as a subprocess, with a timeout and no shell.
4. The result (or failure reason) is stored on the job in Redis.

| Job | Payload | Result |
| --- | --- | --- |
| `video.import` | `provider`, `url`, `keyPrefix`, `maxBytes` | `key`, `fileName`, `sizeBytes`, `contentType` |
| `video.process` | `sourceKey`, `derivedPrefix` | `metadata`, `thumbnailKey`, `previewKeys` |

The processor works on temporary copies and writes results back to storage. In the web app only
`server/storage.ts` talks to storage.

## Analysis

After a video is verified, the web app creates a `VideoAnalysis` row and queues one
`video.analyze` job (id `analyze-{analysisId}`). The processor extracts audio, transcribes it,
picks and describes frames, asks a language model for clips, validates and scores them in code,
and returns one result. It reports stage, percent and AI usage through the job's progress; the
web app copies that into the database whenever a page or API call reads the project, and saves
the result in one transaction. Model answers are cached in object storage so a retry resumes
instead of paying again. Details, scoring and limits: [analysis.md](analysis.md).

## Clip rendering

A `video.render` job cuts one clip: it downloads the source, validates the range against the real
duration, re-encodes with FFmpeg (frame-accurate, H.264/AAC MP4), runs a set of checks, uploads the
clip and thumbnail and reads their sizes back. The web app marks the clip ready only after it has
confirmed the stored objects itself. Details: [clipping.md](clipping.md).

## Exports

A `video.export` job renders the chosen clips into one MP4 (clips cut by the same code as single
renders, then joined) and stores it with a thumbnail. The web app accepts the result only after
reading the stored sizes back. Downloads go through an authenticated route that redirects to a
short-lived signed storage URL. Finished files are removed after a retention period; history stays.
Details: [exports.md](exports.md).

## Request protection

Every signed-in route runs through `withUser`: same-origin check, authentication, then a Redis
rate limit chosen by route kind (`server/rate-limit.ts`). Public routes (webhook, health, sign-in
return) are limited by address only where `TRUST_PROXY` makes the address trustworthy. Pages get a
per-response nonce Content-Security-Policy from `proxy.ts` (`server/csp.ts`). See
[audit.md](audit.md).

## Billing and limits

A plan is a row in `plans`; a person's standing comes from their `subscriptions` row (paid period,
then grace, then Free). Entry points call the checks in `server/billing/entitlements.ts` inside a
per-user Redis lock, count running work as well as finished work, and record usage in the
transaction that accepts a job's result under a unique key, so retries never count twice. Paystack
is reached only through `server/billing/paystack.ts`; its webhooks are verified, stored and
applied idempotently. See [billing.md](billing.md).

## Retry and recovery

- Jobs get 3 attempts with exponential backoff starting at 2 s (`DEFAULT_JOB_OPTIONS`).
- Permanent failures (not a video, refused link, invalid payload) fail at once without retrying.
- Timeouts and killed processes are retried.
- If a processor dies mid-job, the job's lock expires and BullMQ redelivers it.
- Handlers can safely run again. Images have fixed names; a repeated import may leave an extra
  object, removed with the project.
- Temporary folders left by a killed processor are removed at a later startup.
- Redelivery after a crash can take about a minute (lock expiry plus the stalled-job check).

## The contract between TypeScript and Python

`packages/shared/src` defines queue names and schemas. `apps/processor/src/processor/contracts.py`
mirrors them. JSON fixtures in `packages/shared/contracts` are tested from both sides. When you
change a contract, update both and the fixtures.

## Security

- Protected pages and API routes verify the user with Supabase on the server, and require a
  confirmed email. `proxy.ts` (Next.js middleware) only refreshes cookies and redirects early.
- No Supabase key or other secret is sent to the browser.
- Users cannot name a storage key. Every project function is scoped by the signed-in user's id,
  and keys are built on the server. Another user's project is reported as not found.
- State-changing API routes reject cross-site requests. Media routes require the owner and answer
  with short-lived signed URLs.
- Link downloads cannot reach private addresses ([ingestion.md](ingestion.md#download-safety)).
- FFmpeg and FFprobe may only open local files in a short list of container formats, which blocks
  playlist tricks that read other files or fetch URLs.
- Health reports say up or down only. Details go to logs.
- Compose publishes ports on `127.0.0.1` only. The processor has no authentication of its own and
  must stay on a private network.

## Before production

Not done yet: request rate limiting, a Paystack test-mode run, resuming an upload after leaving the page,
Content-Security-Policy, TLS to Redis and PostgreSQL,
structured logging and metrics, CPU/memory limits on media processes, CI.

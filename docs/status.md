# Status

## Personal-use mode (added after Phase 12; NOT deployed)

Guide: [personal-deployment.md](personal-deployment.md).

- `ALLOWED_EMAILS` limits sign-up, sign-in, the auth callbacks, pages and API to the listed
  addresses, enforced on the server (a valid session for another address gets `403` or is sent to
  the login page). Empty means open to anyone, and the production check warns about that.
- `BILLING_ENABLED=false` removes plans, pricing and checkout: one built-in plan with no limits,
  billing page and all `/api/billing/*` routes (including the webhook) answer 404.
- Checked: lint, types, 95 shared + 385 processor + 203 web unit tests, production build, 155
  integration tests (billing off and on), 136 browser tests on the open server, and 5 browser tests
  of the personal install on a second server (`e2e/personal.spec.ts`, run with `PERSONAL_URL`).
- One integration test (`render.test.ts`) was racing the automatic analysis on a stack that has the
  AI stand-in on; it now turns automatic analysis off for itself.
- Not verified: anything on Vercel, Supabase, a managed Redis/Postgres or a real bucket, or Docker
  image builds. The Vercel deployment has not been done.

## Phase 12: production deployment and infrastructure (configuration complete; NOT deployed)

Guides: [deployment.md](deployment.md), [environment.md](environment.md),
[database-setup.md](database-setup.md), [worker-setup.md](worker-setup.md),
[storage-setup.md](storage-setup.md), [troubleshooting.md](troubleshooting.md).

Added: hardened Dockerfiles (web runner and migrate targets; processor with tini, non-root user,
scratch volume, healthchecks), `compose.production.yaml`, per-service production env templates and
`pnpm env:check-production`, Vercel config with a maintenance cron, a CI workflow that builds and
starts both images, JSON logging, a Sentry-compatible error reporter without a new dependency,
a processor heartbeat in Redis (the web app needs no network path to the processor), token-protected
queue and maintenance endpoints, DB pool settings, a graceful-shutdown fix (the old grace timeout
did not bound BullMQ's close), a cap on concurrent renders/exports, backup and restore-test scripts
and an orphan-object sweeper.

Code review of Phase 12 found and fixed: a per-minute Vercel cron (rejected on the free plan; now daily
by default, per-minute documented), a 300 s `maxDuration` above the free plan's limit (now 60 s), `127.x`
addresses wrongly treated as public by the production checks, double error reports for request errors,
and an unpinned Node version for Vercel (`engines.node` 22.x in `apps/web`). A clean checkout installs
and builds with Vercel's commands.

Not verified: building or running either image (sandbox cannot pull base images), Vercel and its
cron, and every real external service (managed PostgreSQL/Redis, R2/S3, Supabase, Paystack, AI
providers, error monitor). Nothing is deployed.


## Phase 11: audit, security and quality assurance (complete; the product is NOT launch-ready)

Full report, fixes, remaining issues and deployment steps: [audit.md](audit.md). Fixed: no rate
limiting, no CSP or HSTS, truncated videos passing verification, an unbounded webhook read,
unindexed foreign keys, paths in file names. Checked: `pnpm verify` (95 shared, 364 processor, 84
web unit tests, lint, types, build), 135 integration tests, 136 Playwright tests (every API route,
every page at three widths with axe, the whole journey), dependency audits.

Not verified, and blocking launch: real Paystack, real Supabase and Google sign-in, real AI
providers, R2/S3, container images, 4K and very large files, load behaviour. Missing: account
deletion, monitoring and CI.

## Phase 10: plans, billing and usage (complete, with the gaps below)

Plans live in the database; Paystack handles checkout, verification, upgrades, downgrades,
cancellation, renewals, failed payments and signed webhooks; usage is an idempotent ledger with
limits enforced on the server at every entry point; there is a billing dashboard and a landing page
that reads the plans. Provider choice (Paystack over Flutterwave), recurring-payment caveats and
setup: [billing.md](billing.md).

Not verified: **nothing has run against the real Paystack** (no keys). Its signature scheme,
response shapes and event payloads come from its documentation and were tested only against a
stand-in I wrote from that documentation. Direct Debit, downgrade promotion without webhooks,
proration (not built), annual plans (not built), Flutterwave (not built), and the prices
(placeholders) also remain open.

## Phase 9: export and download (complete, with the gaps below)

Checked: `pnpm verify` (ruff, mypy, eslint, tsc, 79 shared, 363 processor and 62 web unit tests,
production build), all 72 integration tests through the real queue, processor, storage and
PostgreSQL (including the whole export workflow, authorization, signed link expiry, retry,
retention cleanup, dedupe and deletion), and a scripted Chromium run (34 checks, including
choosing settings, watching an export finish, downloading a real MP4 and probing it, the signed
redirect, history, separate files, delete, and another user refused on every export route). The
processor tests use real FFmpeg and measure where clips start in the joined file, captions per
clip from pixels, volume, and storage failures. Method and limits: [exports.md](exports.md).

Not verified: **4K end to end** (only the refusal and never-enlarge rules; no 2160-pixel source
was rendered and the `EXPORT_ALLOW_4K=true` web path was not run), joins of real footage (phone
video, variable frame rate, long sources; tests used synthetic clips), speed on production
hardware, R2, and the processor image. There is no cancel for a running export, no transitions
between clips, and loudness is evened out per clip, not across the whole export.

## Phase 8: captions and social formats (complete, with the gaps below)

Checked: `pnpm verify` (ruff, mypy, eslint, tsc, 71 shared, 339 processor and 61 web unit tests,
production build), 59 integration tests through `pnpm smoke` including the stack tests, and a
scripted Chromium run (34 checks, including a preset, customisation and manual position saved and
reloaded, a 9:16 suggestion render of the right shape and a real preview export). The processor
tests use real FFmpeg and read pixels: captions appear at the cue time and not outside it, sit at
the chosen position, carry the chosen colours, crops contain the expected picture, and blur
fills the frame. Method and limits: [captions.md](captions.md).

Not verified: face following on real footage (only a photograph and synthetic video), caption
timing from a real transcription provider, non-Latin scripts, the processor image (fonts and
OpenCV were not built into a container), and speed on production hardware. Face following is the
most prominent face, **not** an active-speaker detector.

## Phase 6: clip rendering (complete, with the gaps below)

Checked: processor tests with real FFmpeg (151 in all, 44 new for rendering: cut accuracy, sound
and picture alignment, formats and sizes, invalid ranges, damaged sources and outputs, failed
storage, cleanup), shared contract tests, web unit tests, `pnpm smoke` including a render through
queue, processor, storage and PostgreSQL, and a scripted Chromium run (31 checks, including
rendering a suggestion and ticked clips, playback, range requests, download, isolation, delete and
a phone layout). Details and limits: [clipping.md](clipping.md).

Not verified: rendering of real-world sources (phone footage with rotation, variable frame rate,
HDR, very long or very large files), speed on production hardware, and R2 for rendered files.
All sources tested were synthetic or short.

## Phase 5: video analysis and clip suggestions (complete, with the gaps below)

Checked: processor unit and pipeline tests (real FFmpeg, stand-in model servers), shared contract
tests, web unit tests, `pnpm smoke` including the analysis pipeline through queue, processor,
storage and PostgreSQL against a stand-in AI server, and a scripted Chromium run (30 checks,
including analysis, preview, add to clips, rerun and a phone layout). Method and limits:
[analysis.md](analysis.md).

**Not verified: any real transcription or language model provider.** Request shapes follow the
providers' documentation and are tested against stand-ins only, so the first real run may need
adjustment, and **the quality of suggestions and scores has not been judged on real videos.**

## Phase 4: video upload and link ingestion (complete, with the gaps below)

Checked on Linux with Node 22, PostgreSQL 16, Redis 7.0, FFmpeg 6 and Garage 2.6 running
natively: `pnpm verify`, `pnpm smoke`, and a scripted Chromium run through upload, cancel, retry,
editing, link import, delete and pagination.

## Not yet verified

- **Cloudflare R2 and AWS S3.** Only Garage was used.
- **Real internet links.** No file was fetched from a public site, Dropbox or Google Drive. A
  successful import was tested against a local HTTPS server with a test-only name override.
- **Real AI providers** (Groq, Anthropic, OpenAI-compatible), their rate limits, upload limits,
  prices and the quality of what they return.
- **Containers.** No image has been built or run, including the Garage service in Compose.
- **Real Supabase and Google sign-in.** Auth was exercised against a temporary stand-in server.
- **Large files.** The largest upload tested was about 60 MB, on one machine.
- PostgreSQL 17 and Redis 7.4, macOS, Windows, Safari, Firefox and real phones.

## Known limitations

- An upload resumes only while its page stays open.
- No YouTube, TikTok or similar imports, by design.
- Some MKV and MOV files process correctly but do not preview in a browser.
- Failed and deleted projects keep their files until removed permanently.
- The maintenance run needs a long-running web server.
- No rate limits on requests. Plan limits exist now (storage, minutes, counts), but test a Paystack purchase in test mode before exposing this publicly.
- No account deletion or email change screen.
- The editor uses a project's first composition.
- Prices are placeholders in the `plans` table.

- No cancelling a running render, and no per-user storage quota for rendered files.
- Rendering uses CPU; `WORKER_CONCURRENCY` clips render at once.
- Analysis spends money when configured; per-plan monthly quotas now apply.
- Speaker labels depend on the provider and are not consistent across long videos.

## Suggested next phase

A test-mode run against the real Paystack, then request rate limiting and account deletion before any public exposure.

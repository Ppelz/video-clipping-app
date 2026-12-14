# Production-readiness audit (Phase 11)

Date: 2026-12-12. Scope: the whole repository (web app, processor, shared contracts, database,
compose files, docs). Method: read the code and configuration, ran every automated suite, drove
the running app with a real browser and with raw HTTP, wrote tests for each gap, and fixed what
was found.

**Verdict: not production-ready.** The application is functionally complete and the code paths
are well tested, but several integrations the product depends on have never been run against the
real service, and some operational pieces do not exist yet. Section 3 lists exactly what.

## 1. What was found and fixed

| # | Finding | Severity | Fix | Test |
| --- | --- | --- | --- | --- |
| 1 | **No request rate limiting anywhere.** Anyone signed in could start unlimited imports, jobs and payment calls; public routes were unthrottled. | High | Redis fixed-window limiter (`server/rate-limit.ts`) applied to every signed-in route by kind (read 1200/min, write 240, ingest 30, jobs 30, billing 20, upload parts 900) and to the webhook, health and sign-in return routes by address. 429 with `Retry-After`. Fails open, with a logged error, if Redis is down. | `security.test.ts` (exact under a 10-way burst, per-person, window reset, no immortal counters), `api.spec.ts` |
| 2 | **No Content-Security-Policy and no HSTS.** | High | Per-response nonce CSP built in `proxy.ts` from the real storage and sign-in origins (`script-src 'self' 'nonce-…' 'strict-dynamic'`, `object-src 'none'`, `frame-ancestors 'none'`, `base-uri`, `form-action`); HSTS when `APP_URL` is https; all pages rendered per request so each gets a nonce. | `api.spec.ts` (policy and nonce on every public page, fresh nonce per response), browser run with zero console errors (a blocked script logs one) |
| 3 | **A truncated video that kept its index at the start passed verification**, became READY, and failed later. | High | The process job decodes a frame at 90% of the stated length; failure makes the video permanently invalid with a plain message. | `test_media.py`, `audit.test.ts` |
| 4 | **Webhook buffered the whole body** before checking its size. | Medium | Reads as a stream and stops at 1 MB; 413. | `api.spec.ts` |
| 5 | **File names with slashes or control characters were accepted** (not exploitable: storage keys are built on the server, names are escaped and sent URL-encoded in download headers). | Low | Refused at the API boundary. | `projects.test.ts` (shared), `api.spec.ts` |
| 6 | **Two foreign keys without indexes** (`clip_renders.suggested_clip_id`, `clip_selection_id`, both ON DELETE SET NULL, so deletes scanned the table) and unindexed billing lookups. | Medium | Migration `20261212000000_audit_indexes` (5 indexes). Checked every foreign key against `pg_index`; none remain unindexed. | `migration.test.ts`, `prisma migrate diff` empty |
| 7 | **Locale-dependent formatting on the billing page broke hydration** (found in Phase 10). | Medium | Deterministic date and money formatting. | browser run |
| 8 | **A renewal recorded before the old period ended was treated as "not paid"** (Phase 10). | Medium | Period logic stays in the paid period. | unit and browser tests |
| 9 | **The browser test run only existed as a scratch script outside the repository.** | Process | Committed as Playwright specs (`apps/web/e2e`): API, every-page audit with axe, full journey. | the specs |
| 10 | Python advisory: `semver` 3.1.0 (CVE-2026-140095, fixed in 3.1.3). | Low (accepted) | **Not fixed:** the latest `bullmq` (3.7.0) pins `semver==3.1.0`. It is used only to compare the version string of our own Redis. Recheck when bullmq updates. | `pip-audit` |

Checked and found sound (no change needed): CSRF defence on state-changing routes; authorization
on every signed-in API route (signed-out 401, other user 404, each enumerated in `api.spec.ts`); input
validation with strict schemas; SSRF protection (private, loopback, link-local and metadata
addresses refused at the API; resolved addresses re-checked by the fetcher, covered by processor
tests); storage private by default, signed links bound to one key and expiring (tested against the
real storage service); secrets only in environment variables and never in responses (tested);
duplicate-job protection (deterministic queue job ids, request-hash dedupe for renders and
exports, unique usage keys, per-user lock); uploads (multipart, completeness check, magic-byte
and FFprobe verification, nothing kept on rejection); no whole-file reads into memory in the
processor or web app (the only whole-object read is a small JSON cache entry).

## 2. What was tested

| Suite | Count | Where |
| --- | --- | --- |
| Shared contracts (Vitest) | 95 | `packages/shared/test` |
| Web unit (Vitest) | 84 | `apps/web/test/unit` |
| Processor (pytest, real FFmpeg) | 364 | `apps/processor/tests` |
| Integration (Vitest; real PostgreSQL, Redis, storage, processor, FFmpeg) | 135 | `apps/web/test/integration` |
| End to end (Playwright, real browser) | 136 | `apps/web/e2e` |
| Static | ruff, mypy, ESLint (0 warnings), `tsc` strict, production build | `pnpm verify` |

Video-processing failures exercised: unsupported and empty files, a web page renamed `.mp4`,
damaged and truncated videos, audio-only files, no audio, a one-hour video (refused on Free,
processed on Business), a multipart upload larger than one part, failed transcription, failed
analysis (earlier suggestions kept), invalid and out-of-range timestamps, failed encoding, failed
storage (retryable, nothing half-stored), failed joins, failed exports and their retries.

Accessibility: axe (WCAG 2 A and AA) finds nothing on any page at phone, tablet and desktop
widths; every control has a name; focus is visible on keyboard tab stops. Automated scans do not
replace a manual screen-reader pass, which was not done.

## 3. Remaining issues (read before launching)

**Integrations never run against the real service**
- **Paystack.** Signature scheme, response shapes and event payloads follow its documentation and
  were tested only against a stand-in. Run a test-mode purchase, renewal, failure, cancellation and
  downgrade first. Direct Debit and mobile-money behaviour unchecked.
- **Supabase Auth and Google sign-in.** Only a stand-in server was used (email confirmation links,
  password reset emails and OAuth redirects are untested for real).
- **AI providers** (transcription and language model): only a stand-in. Suggestion quality, cost,
  rate limits and failure behaviour of the real services are unknown.
- **Cloudflare R2 / AWS S3.** Only Garage. CORS, signed-URL and multipart behaviour should be
  re-checked on the real service (error codes differ: Garage answers 400 for an expired link where
  AWS answers 403).
- **Containers.** No image has been built or run (web, processor, Compose).
- **4K end to end**, very large (multi-GB) uploads, real phone footage with variable frame rate,
  and speed on production hardware.

**Missing**
- Account deletion and data export, email change.
- Monitoring, alerting, structured logs and metrics; a CI pipeline; documented backups and restore
  drills; TLS to PostgreSQL and Redis.
- Load testing and a soak test (memory growth over days was reviewed, not measured).
- Cancelling a running render or export; resuming an upload after the page is closed.

**Limits of what was built**
- The rate limiter is a fixed window (a burst across a window edge can reach 2x), and is per
  person, so many accounts defeat it. Sign-up abuse is left to Supabase's own limits.
- CSP allows inline *styles* (the component library sets style attributes); scripts are strict.
- The processor has no authentication; it exposes only health and capability routes and takes work
  from Redis, so Redis and the processor port must stay on a private network.
- Truncation is detected only if the file is cut before 90% of its length.
- One worker pool serves analysis, rendering and exports (`WORKER_CONCURRENCY`, default 2), so a
  burst of heavy exports can delay analyses. Priority by plan applies, fairness between people of
  the same plan does not.
- Billing renewals and downgrade promotion depend on Paystack webhooks being delivered.
- Dependency advisory above (accepted).

## 4. Security notes

- Authentication: Supabase on the server for every page and route; verified email required.
- Authorization: every query is scoped by the signed-in user's id; other people's resources are
  reported as not found (so existence is not revealed).
- Rate limiting needs `TRUST_PROXY=true` **only** behind exactly one reverse proxy that appends
  the caller's address to `X-Forwarded-For`; otherwise signed-out routes share one bucket
  (webhook, health) or skip the limit (sign-in return), by design.
- Webhooks: HMAC-SHA512 with timestamp tolerance, raw-body size cap, stored and deduplicated.
- Secrets: never sent to the browser; `.env` is not packaged; the repository scan finds none.
- Storage: private bucket, signed links only, downloads forced to `attachment`.

## 5. Performance notes

- All foreign keys and every hot filter (projects list, usage ledger, payments, exports, renders)
  are indexed; the list query uses a keyset index. Index choices were reviewed from the queries
  and the catalog, **not** profiled under production-sized data.
- No response caching was added on purpose: plans are read by primary key (3 rows) and must apply
  at once when edited; media goes straight to storage through signed links, never through the app.
- The processor streams files to disk and runs FFmpeg as separate processes with timeouts and
  scratch cleanup (tested after every failure). 4K needs substantial CPU and memory
  (`EXPORT_ALLOW_4K`, off by default).
- Tune `WORKER_CONCURRENCY` to cores and memory; run more processor replicas for throughput.

## 6. Environment variables

Required: `DATABASE_URL`, `REDIS_URL`, `APP_URL`, `S3_ENDPOINT`, `S3_BUCKET`,
`S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`,
`PROCESSOR_URL`. Strongly recommended: `S3_PUBLIC_ENDPOINT`, `PAYSTACK_SECRET_KEY`,
`PAYSTACK_WEBHOOK_SECRET`, the transcription and language-model settings (processor). New in this
phase: `RATE_LIMIT_ENABLED` (default `true`), `TRUST_PROXY` (default `false`). The full list with
defaults is in the README and `.env.example`.

## 7. Deployment

*Superseded by [deployment.md](deployment.md) (Phase 12), which has the full order of operations and checklist. Kept for reference.*

1. Provision PostgreSQL 16, Redis 7 (private network, password), an S3-compatible bucket (private,
   CORS allowing your `APP_URL` for PUT) and a Supabase project (email confirmation on; set the
   site URL and redirect URLs; email templates pointing at `/auth/confirm`, see the README).
2. Set the environment (section 6). Use `sk_test_` Paystack keys until the test-mode run passes.
3. `pnpm install`, then `pnpm db:deploy` (migrations are forward-only: **back up first**), then
   `pnpm storage:setup` and `pnpm billing:sync-plans`.
4. Build and run the web app (`pnpm build`, standalone server) and the processor (separate
   host or container with FFmpeg; the processor port and Redis must not be public).
5. Put one TLS-terminating reverse proxy in front of the web app, set `APP_URL` to the https
   address and `TRUST_PROXY=true` if it appends `X-Forwarded-For`. Point the Paystack webhook at
   `{APP_URL}/api/billing/webhook`.
6. Check `/api/health/ready`, then run `pnpm --filter @clipping/web e2e` against a staging copy
   with the stand-ins (see `apps/web/e2e/README.md`), and do the manual test-mode purchase.
7. Do not go live until every item under "Integrations never run against the real service" has
   been exercised in staging.

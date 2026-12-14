# End-to-end tests (Playwright)

Three specs, run in this order of cost:

| Spec | What it proves | Needs |
| --- | --- | --- |
| `api.spec.ts` | Every API route from the outside: signed-out refusal, cross-site refusal, schema validation, clean error bodies, one person cannot reach another's project, rate limiting, webhook signature and size, the browser security policy | web, PostgreSQL, Redis, sign-in stand-in |
| `pages.spec.ts` | Every page at phone, tablet and desktop widths: loads, no console errors, no sideways scroll, one heading, working links, images load, controls have names, axe WCAG 2 A/AA finds nothing, keyboard focus is visible | the above + processor and storage (it uploads a small video) |
| `journey.spec.ts` | The whole product in a browser: upload, processing, editor, captions, formats, analysis, rendering, export and download, delete and restore, billing, isolation between users | the above + AI stand-in and Paystack stand-in |

Stand-ins are used **only** for services that cost money or need an account:

- Supabase sign-in: `e2e/support/fake_gotrue.py` (any password works; addresses starting with
  `unconfirmed` or `pending` are unconfirmed). Point `SUPABASE_URL` at it.
- AI models: `apps/processor/tests/stub_ai_server.py` (model names must start with `stub-`).
- Paystack: `node --experimental-strip-types apps/web/test/support/paystack-stub.ts 18921` with
  `PAYSTACK_SECRET_KEY=sk_test_stub PAYSTACK_WEBHOOK_SECRET=whsec_e2e PAYSTACK_BASE_URL=http://127.0.0.1:18921`.

Everything else is real: the production build of the web app, the processor, FFmpeg, PostgreSQL,
Redis and S3-compatible storage.

## Run

```bash
pnpm infra:up && pnpm db:deploy && pnpm storage:setup
pnpm --filter @clipping/web build
# start the processor (with the AI stand-in), the sign-in stand-in, the Paystack stand-in and the
# built web app (`node apps/web/.next/standalone/apps/web/server.js` after copying static files,
# as the Dockerfile does), with the variables above.
export DATABASE_URL=...   # the journey and pages specs set plans directly; needs `psql` on PATH
export S3_ENDPOINT=... S3_REGION=... S3_BUCKET=... S3_ACCESS_KEY_ID=... S3_SECRET_ACCESS_KEY=...
pnpm --filter @clipping/web e2e          # all three
pnpm --filter @clipping/web e2e e2e/api.spec.ts
```

`E2E_BASE_URL` defaults to `http://localhost:3000`. Needs `ffmpeg` (it generates its own test
videos) and a Chromium that matches the pinned Playwright (`pnpm exec playwright install chromium`).

The journey spec runs in order and shares state: run it whole. Rate limits are per person, and
`api.spec.ts` uses new people on every run so reruns do not interfere.

Not covered here (covered by integration tests instead, because they need a processor started
with a test-only name override): fetching a real direct video link and a refused platform link.

## Personal installation spec

`personal.spec.ts` checks the email allow-list and the billing switch. It needs a second web server
started like the main one but with `ALLOWED_EMAILS=me@example.com BILLING_ENABLED=false` and its own
`PORT`, and `PERSONAL_URL` pointing at it. Without `PERSONAL_URL` the spec is skipped.

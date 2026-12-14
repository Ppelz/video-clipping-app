# Billing, plans and usage

Plans, payments (Paystack) and usage limits. Everything that decides what a person may do is
enforced on the server; the pages only display it.

## 1. Choosing a provider: Paystack, not Flutterwave

Checked against each provider's own documentation (see Sources) for a Nigeria-focused product.

| Question | Paystack | Flutterwave |
| --- | --- | --- |
| Recurring methods | Cards; Direct Debit (Nigeria only). Mobile money authorisations are **not reusable**. | Payment plans work with **cards only**. |
| Hosted plans and subscriptions | Yes (plans, subscriptions, `plan` code on a transaction) | Yes (payment plans) |
| Change plan in place | No endpoint. Create a new subscription (optionally with `start_date`) and disable the old one. | Not documented; subscriptions are tied to the customer's email. |
| Cancel / resume | `disable` / `enable`, each needs the subscription code and email token | Cancel / activate payment plan |
| Webhook verification | `Paystack-Signature: t=<ts>,v1=<keyid>:<sig>`, HMAC-SHA512 of `<ts>.<body>`, with a replay window; older `X-Paystack-Signature` HMAC of the body | A static `verif-hash` header compared for equality. No signature over the body. |
| Retries of failed deliveries | Every 3 minutes four times, then hourly for up to 72 hours | Documented, but verification is weaker |

Decision: **Paystack**. Its webhook signing is a real signature with a timestamp, its plan and
subscription model covers what we need, and it documents which channels can recur. Flutterwave
is not implemented. All provider calls live in `apps/web/src/server/billing/paystack.ts`, so a
second provider would be one more module, not a rewrite.

### What this means for payment methods

Do not assume every payment recurs. In this build:

- **Card payments** (and Direct Debit, if Paystack enables it for your account) create a
  subscription. Paystack charges again each month and tells us by webhook.
- **A payment that cannot recur** (mobile money, bank transfer, USSD) still succeeds and still
  grants the plan, but for **one period only**. The billing page says "Does not renew
  automatically" and the person pays again to continue. Nothing is promised that the method
  cannot deliver.
- **Downgrades** are booked as a new subscription starting at the end of the period. They need a
  stored, reusable card authorisation; without one the server answers 409 and explains why.

## 2. Plans

Plans live in the `plans` table (one row per tier), not in code. Edit a row and the change applies
at once, with no deploy. `limits` is JSON checked on every read against `planLimitsSchema`
(`packages/shared/src/billing.ts`); a misspelt or missing key fails loudly instead of silently
granting unlimited use. A `null` allowance means unlimited.

Starting values (placeholders; change the prices before launch):

| | Free | Pro | Business |
| --- | --- | --- | --- |
| Price (monthly, NGN) | 0 | 15,000 | 45,000 |
| Projects at a time | 3 | 30 | 200 |
| Longest single video (min) | 20 | 120 | 240 |
| Upload minutes / month | 30 | 600 | 3,000 |
| Processed minutes / month | 30 | 600 | 3,000 |
| AI analyses / month | 5 | 100 | 600 |
| AI clip suggestions / month | 20 | 600 | 3,000 |
| Rendered clips / month | 20 | 600 | 3,000 |
| Exports / month | 5 | 200 | 1,500 |
| Storage (GB) | 2 | 50 | 500 |
| Clips in one export | 3 | 20 | 100 |
| Export quality up to | 720p | 1080p | 2160p (4K) |
| Caption customisation | no | yes | yes |
| Advanced editing (manual crop, blurred background) | no | no | yes |
| Queue priority (lower runs first) | 10 | 5 | 1 |

"4K where supported": Business *allows* 2160p, but the export still needs `EXPORT_ALLOW_4K=true`
on web and processor and a source at least 2160 pixels on the short side (see exports.md).

Change a plan's values:

```sql
UPDATE plans
SET limits = jsonb_set(limits, '{monthlyExports}', '300'), updated_at = now()
WHERE tier = 'PRO';
-- Price changes need a matching plan at Paystack, so use the sync script (section 3).
UPDATE plans SET price_minor = 2000000 WHERE tier = 'PRO';  -- then: pnpm billing:sync-plans
```

## 3. Configuring Paystack

1. Create a Paystack account. Stay in **test mode** (`sk_test_…`) until you are ready.
2. In Settings > API Keys & Webhooks, copy the secret key into `PAYSTACK_SECRET_KEY` and the
   webhook signing secret (`whsec_…`) into `PAYSTACK_WEBHOOK_SECRET`. Both are server-only.
3. Set the webhook URL to `{APP_URL}/api/billing/webhook`. It must be reachable from the
   internet over HTTPS. No sign-in is required; the signature is the authentication.
4. Apply the migration and create the paid plans at Paystack:

   ```bash
   pnpm db:deploy              # migration 20261211000000_billing (no down migration)
   pnpm billing:sync-plans     # creates or updates Pro and Business at Paystack
   pnpm billing:sync-plans -- --dry-run   # shows what it would do
   ```

   The script stores each Paystack plan code in `plans.paystack_plan_code`. A paid plan without a
   code cannot be bought; the billing page says so instead of failing at checkout.
5. Set `BILLING_GRACE_DAYS` if three days of grace after a missed renewal is not what you want.

| Variable | Needed | Meaning |
| --- | --- | --- |
| `PAYSTACK_SECRET_KEY` | for billing | Server-side API key. Never sent to the browser. |
| `PAYSTACK_WEBHOOK_SECRET` | recommended | Signs webhooks (`whsec_…`). Falls back to the secret key's older scheme if empty. |
| `PAYSTACK_BASE_URL` | no | Default `https://api.paystack.co`. Only change for a test double. |
| `BILLING_GRACE_DAYS` | no | 0 to 30, default 3. |

Without keys the app runs normally with everyone on Free; the billing page and landing page say
that payments are not set up, and the upgrade buttons are disabled with the reason.

## 3a. How a plan is bought and kept

- **Checkout.** `POST /api/billing/change {plan}` creates a `payments` row (`PENDING`, our
  reference `clp_<uuid>`) and a Paystack transaction with the plan code, then returns the hosted
  page URL. Starting a checkout grants nothing.
- **Verification.** The person returns to `/dashboard/billing?reference=…`, and the page calls
  `POST /api/billing/verify`, which asks Paystack for the transaction. The plan is granted only if
  the status is `success`, the currency matches and the amount is at least the plan price. The
  webhook `charge.success` does the same; whichever comes first wins and the other changes
  nothing (the payment flips to `SUCCEEDED` once). Another person's reference answers 404.
- **Renewals.** `charge.success` for a subscription's plan code extends the period from its end,
  once per charge reference.
- **Failures.** `invoice.payment_failed` marks the subscription `PAST_DUE`, records a `FAILED`
  payment with Paystack's reason (once per invoice) and shows it on the billing page. The paid
  period keeps working, then `BILLING_GRACE_DAYS`, then the account drops to Free. A later
  successful charge clears it. Paystack's documentation on how often it retries a failed charge
  is inconsistent, so the app relies on whatever Paystack sends and never assumes a retry.
- **Upgrade** (including Free to paid): a new checkout at full price immediately, no proration.
  The old subscription is moved aside and disabled at Paystack; if Paystack is unreachable that is
  retried by the maintenance run, and a definite refusal (already gone) stops the retries.
- **Downgrade**: books a Paystack subscription that starts when the current period ends, disables
  the old one, and keeps the current plan until then. When the first charge of the cheaper plan
  arrives, it takes over. Choosing the current plan again cancels the booked downgrade.
- **Cancel**: disables the subscription at Paystack; the plan stays until the period ends.
  **Resume** enables it again. If Paystack cannot be reached the local state is left unchanged and
  the person is told.
- **Webhook idempotency**: each delivery is stored in `billing_events` keyed by a hash of its raw
  body. A repeat is answered "Already handled." A handler error is stored as `failed` and answered
  500 so Paystack delivers it again.
- **Card changes**: `GET /api/billing/portal` returns Paystack's hosted link for updating the card.

## 4. Usage and limits

Usage is an **append-only ledger** (`usage_records`) with a unique idempotency key per event, plus
live counts for things that are a state rather than an event.

| Meter | Source | Recorded |
| --- | --- | --- |
| Projects | live count of projects not deleted | |
| Storage | source videos (including deleted ones awaiting purge) + finished full renders + export files still stored | |
| Upload minutes | `VIDEO_MS` | when processing accepts the video (key `video:{projectId}`) |
| Processed minutes | `TRANSCRIPTION_MS` | when a transcription is accepted |
| AI analyses | `ANALYSIS` | `analysis:{id}` |
| Generated clips | `CLIP_SUGGESTED` | `clips-suggested:{analysisId}` |
| Renders | `RENDER` | `render:{id}`; previews are free |
| Exports | `EXPORT` | `export:{id}` |

**No double counting on retry.** Usage is written in the same transaction that accepts the
processor's result, under a unique key per job. A retried job re-sends the same result, the key
already exists, and nothing is added. Failed jobs record nothing. Deleting something never gives
usage back.

**Enforcement** is in the services that start work, never in the browser:

- uploads and imports (project count, storage, upload minutes) and again when the real duration
  is known (single-video length, minutes left; the project fails with `plan_limit`);
- analysis (count, minutes, and `maxClips` is **clamped** to the AI clips left);
- renders and exports (monthly counts, resolution, clips per export, caption customisation,
  advanced framing);
- saving in the editor (styling is checked only where it was changed, so someone who downgraded can
  still trim a clip that already had custom captions);
- the queue: every job gets a BullMQ priority from the plan (lower runs first).

A check counts **work already running** as well as finished work, and check-and-create happens
inside a **per-user Redis lock** (`lock:billing:{userId}`), so two simultaneous requests cannot
both take the last unit. Refusals are HTTP 402 with code `plan_limit` and a message that names the
limit and the plan.

The usage period is the billing period (rolled forward monthly if a renewal is late) or, on Free,
the calendar month in UTC.

## 5. Tests

- `packages/shared/test/billing.test.ts`: plan schema, defaults, helpers.
- `apps/web/test/unit/billing.test.ts`: period and grace maths, webhook signature scheme
  (rotation, tolerance, legacy), display helpers; `env.test.ts` for the settings.
- `apps/web/test/integration/billing.test.ts` (43 tests, real PostgreSQL and Redis, a stand-in
  Paystack server in `test/support/paystack-stub.ts`): plans from the database, edited limits and
  loud failure on a typo, checkout, verification (pending, paid, underpaid, failed, someone else's
  reference), webhooks (signatures, duplicates, ordering, renewals, failures, cancellations),
  upgrade, downgrade, cancel and resume with provider failures, grace, every limit, priority,
  ledger idempotency, the lock, and the summary shape.
- `exports.test.ts`: one ledger row per export after a retry, and two simultaneous exports with
  one left: exactly one succeeds.
- The Chromium run covers the billing page end to end against the stand-in.

## 6. Not verified, and limits

- **Nothing has run against the real Paystack.** No keys were available. Request and response
  shapes, the signature scheme and event payloads follow Paystack's documentation and were tested
  only against a stand-in written from the same documentation. Run a test-mode purchase, renewal,
  failure and cancellation before relying on it.
- Direct Debit behaviour, and which channels your account enables, were not checked.
- Downgrade promotion and renewals depend on webhooks being delivered; there is no polling
  fallback. Paystack retries for up to 72 hours.
- Only one replaced subscription is tracked at a time.
- No proration, no annual interval, no coupons, no taxes or invoices, no refunds screen.
- Prices are placeholders and are in kobo (NGN) only.
- Flutterwave is not implemented.

## Sources

- Paystack: Recurring payments, Subscriptions, Webhooks (paystack.com/docs), Subscription API.
- Flutterwave: Payment plans and Webhooks (developer.flutterwave.com/docs).

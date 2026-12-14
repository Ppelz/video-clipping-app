/**
 * Billing end to end against a real database and Redis, with a stand-in for Paystack's API
 * (test/support/paystack-stub.ts). What this proves: our own logic for checkout, verification,
 * webhooks, plan changes, cancellation, grace periods and limits. What it cannot prove: that
 * Paystack's real service answers and signs exactly like the stand-in, which is built from
 * Paystack's documentation.
 */
import { createHmac, randomUUID } from "node:crypto";
import { DEFAULT_PLANS, captionPreset, type PlanTier } from "@clipping/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.PAYSTACK_SECRET_KEY = "sk_test_stub";
  process.env.PAYSTACK_WEBHOOK_SECRET = "whsec_integration";
  process.env.PAYSTACK_BASE_URL = "http://127.0.0.1:18921";
  process.env.BILLING_GRACE_DAYS = "3";
});

import {
  assertCanAnalyze,
  assertCanExport,
  assertCanRender,
  assertCanStartUpload,
  assertSaveAllowed,
  assertVideoFits,
  getEntitlements,
  jobPriority,
} from "@/server/billing/entitlements";
import { withUserLock } from "@/server/billing/lock";
import { getPlan } from "@/server/billing/plans";
import {
  advanceBilling,
  cancelSubscription,
  changePlan,
  getBillingSummary,
  getPaymentMethodLink,
  handleWebhook,
  resumeSubscription,
  settleSuperseded,
  verifyCheckout,
} from "@/server/billing/service";
import { recordUsage } from "@/server/billing/usage";
import { getDb } from "@/server/db";
import { closeMediaQueue } from "@/server/queue";
import { closeRedis } from "@/server/redis";
import { ensureUserProfile } from "@/server/users";
import { startPaystackStub, type PaystackStub } from "../support/paystack-stub";

const WEBHOOK_SECRET = "whsec_integration";
const PRO_CODE = "PLN_pro_test";
const BUSINESS_CODE = "PLN_biz_test";
const DAY = 86_400_000;
const GB = 1024 ** 3;

let stub: PaystackStub;
const users: string[] = [];
const db = () => getDb();

async function newUser(plan?: PlanTier) {
  const id = randomUUID();
  const email = `${id}@test.invalid`;
  await ensureUserProfile({ id, email });
  users.push(id);
  if (plan && plan !== "FREE") await setSub(id, { plan });
  return { id, email };
}

async function setSub(
  userId: string,
  data: {
    plan?: PlanTier;
    status?: "ACTIVE" | "PAST_DUE" | "CANCELED";
    start?: Date;
    end?: Date;
    authorizationCode?: string | null;
    providerSubscriptionId?: string | null;
    providerEmailToken?: string | null;
    cancelAtPeriodEnd?: boolean;
  } = {},
) {
  const start = data.start ?? new Date(Date.now() - 5 * DAY);
  await db().subscription.update({
    where: { userId },
    data: {
      plan: data.plan ?? "PRO",
      status: data.status ?? "ACTIVE",
      currentPeriodStart: start,
      currentPeriodEnd: data.end ?? new Date(start.getTime() + 30 * DAY),
      ...(data.authorizationCode !== undefined
        ? { authorizationCode: data.authorizationCode }
        : {}),
      ...(data.providerSubscriptionId !== undefined
        ? { providerSubscriptionId: data.providerSubscriptionId }
        : {}),
      ...(data.providerEmailToken !== undefined
        ? { providerEmailToken: data.providerEmailToken }
        : {}),
      ...(data.cancelAtPeriodEnd !== undefined
        ? { cancelAtPeriodEnd: data.cancelAtPeriodEnd }
        : {}),
    },
  });
}

const sub = (userId: string) => db().subscription.findUniqueOrThrow({ where: { userId } });
const callsTo = (method: string, path: string) =>
  stub.calls.filter((c) => c.method === method && c.path === path);

// --- signed webhook deliveries ---------------------------------------------------------------

function deliver(event: string, data: Record<string, unknown>, opts: { tamper?: boolean } = {}) {
  const raw = JSON.stringify({ event, data, nonce: randomUUID() });
  const t = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha512", WEBHOOK_SECRET).update(`${t}.${raw}`).digest("hex");
  return handleWebhook(opts.tamper ? raw.replace(event, `${event}x`) : raw, {
    signature: `t=${t},v1=key_1:${signature}`,
    legacySignature: null,
  });
}
/** The same bytes again, as the provider does when it retries. */
function redeliver(raw: string) {
  const t = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha512", WEBHOOK_SECRET).update(`${t}.${raw}`).digest("hex");
  return handleWebhook(raw, { signature: `t=${t},v1=key_1:${signature}`, legacySignature: null });
}

const customerOf = (email: string) => ({ customer_code: `CUS_${email.slice(0, 8)}`, email });
const transaction = (over: Record<string, unknown>) => ({
  id: Math.floor(Math.random() * 1e9),
  status: "success",
  currency: "NGN",
  channel: "card",
  paid_at: new Date().toISOString(),
  authorization: { authorization_code: "AUTH_test", reusable: true, channel: "card" },
  ...over,
});

/** Starts a checkout and "pays" it at the stand-in, returning the reference. */
async function checkout(user: { id: string; email: string }, plan: "PRO" | "BUSINESS") {
  const result = await changePlan(user.id, { plan });
  if (result.action !== "checkout") throw new Error(`expected a checkout, got ${result.action}`);
  const row = await db().payment.findUniqueOrThrow({ where: { reference: result.reference } });
  stub.transactions.set(
    row.reference,
    transaction({
      reference: row.reference,
      amount: row.amountMinor,
      customer: customerOf(user.email),
      plan: plan === "PRO" ? PRO_CODE : BUSINESS_CODE,
    }),
  );
  return result.reference;
}
async function buy(user: { id: string; email: string }, plan: "PRO" | "BUSINESS") {
  const reference = await checkout(user, plan);
  expect(await verifyCheckout(user.id, { reference })).toMatchObject({ status: "paid" });
  return reference;
}

// --- projects for measuring ------------------------------------------------------------------

async function makeProject(
  userId: string,
  opts: { sizeBytes?: number; durationMs?: number; deleted?: boolean } = {},
) {
  return db().project.create({
    data: {
      userId,
      title: "T",
      status: "READY",
      deletedAt: opts.deleted ? new Date() : null,
      sourceVideo: {
        create: {
          fileName: "a.mp4",
          sizeBytes: BigInt(Math.round(opts.sizeBytes ?? 1000)),
          verifiedAt: new Date(),
          ...(opts.durationMs
            ? {
                metadata: {
                  create: {
                    durationMs: opts.durationMs,
                    width: 1280,
                    height: 720,
                    videoCodec: "h264",
                  },
                },
              }
            : {}),
        },
      },
      compositions: { create: { title: "Main" } },
    },
    include: { sourceVideo: true, compositions: true },
  });
}

async function ledger(userId: string, kind: string, quantity: number, daysAgo = 0) {
  await db().usageRecord.create({
    data: {
      userId,
      kind: kind as "EXPORT",
      quantity: BigInt(quantity),
      idempotencyKey: randomUUID(),
      createdAt: new Date(Date.now() - daysAgo * DAY),
    },
  });
}

const refused = async (promise: Promise<unknown>, status: number, message: RegExp) => {
  const error = (await promise.then(
    () => null,
    (e: unknown) => e,
  )) as { status?: number; code?: string; message?: string } | null;
  expect(error, "should have been refused").not.toBeNull();
  expect(error?.status).toBe(status);
  expect(error?.message).toMatch(message);
  return error;
};

beforeAll(async () => {
  stub = await startPaystackStub(18921);
  await db().plan.update({ where: { tier: "PRO" }, data: { paystackPlanCode: PRO_CODE } });
  await db().plan.update({
    where: { tier: "BUSINESS" },
    data: { paystackPlanCode: BUSINESS_CODE },
  });
});

afterAll(async () => {
  await db().plan.updateMany({ data: { paystackPlanCode: null } });
  await db().user.deleteMany({ where: { id: { in: users } } });
  await stub.close();
  await closeMediaQueue();
  await closeRedis();
  await db().$disconnect();
});

// ---------------------------------------------------------------------------------------------

describe("the plans table", () => {
  it("holds the starting plans, and they match the shared defaults", async () => {
    for (const expected of DEFAULT_PLANS) {
      const plan = await getPlan(expected.tier);
      expect(plan).toMatchObject({
        name: expected.name,
        priceMinor: expected.priceMinor,
        currency: expected.currency,
        sortOrder: expected.sortOrder,
      });
      expect(plan.limits).toEqual(expected.limits);
    }
  });

  it("applies an edited limit at once, with no deploy, and refuses a typo loudly", async () => {
    const original = (await getPlan("PRO")).limits;
    const user = await newUser("PRO");
    try {
      await db().plan.update({
        where: { tier: "PRO" },
        data: { limits: { ...original, monthlyExports: 1 } },
      });
      expect((await getEntitlements(user.id)).limits.monthlyExports).toBe(1);
      await ledger(user.id, "EXPORT", 1);
      await refused(
        assertCanExport(user.id, { files: 1, clipsPerFile: 1, resolution: "720p", formats: [] }),
        402,
        /includes 1 exports/,
      );
      await db().plan.update({
        where: { tier: "PRO" },
        data: { limits: { ...original, monthlyExport: 1 } as never },
      });
      await expect(getPlan("PRO")).rejects.toThrow(/limits of the PRO plan are invalid/);
    } finally {
      await db().plan.update({ where: { tier: "PRO" }, data: { limits: original } });
    }
  });
});

describe("checkout and payment verification", () => {
  it("starts a checkout for a plan, and grants nothing until the payment is confirmed", async () => {
    const user = await newUser();
    const result = await changePlan(user.id, { plan: "PRO" });
    expect(result).toMatchObject({ action: "checkout" });
    if (result.action !== "checkout") return;
    expect(result.url).toContain(`/pay/${result.reference}`);

    const init = callsTo("POST", "/transaction/initialize").find(
      (c) => c.body?.reference === result.reference,
    );
    expect(init?.body).toMatchObject({
      email: user.email,
      plan: PRO_CODE,
      amount: 1_500_000,
      currency: "NGN",
      metadata: { userId: user.id, plan: "PRO" },
    });
    expect(String(init?.body?.callback_url)).toContain(
      `/dashboard/billing?reference=${result.reference}`,
    );
    expect(
      await db().payment.findUniqueOrThrow({ where: { reference: result.reference } }),
    ).toMatchObject({
      userId: user.id,
      status: "PENDING",
      plan: "PRO",
      amountMinor: 1_500_000,
    });
    // Nobody is upgraded by starting a checkout.
    expect((await getEntitlements(user.id)).plan.tier).toBe("FREE");
  });

  it("makes a payment real only after the provider confirms it, and only once", async () => {
    const user = await newUser();
    const reference = await checkout(user, "PRO");

    stub.transactions.set(
      reference,
      transaction({
        reference,
        amount: 1_500_000,
        status: "ongoing",
        customer: customerOf(user.email),
      }),
    );
    expect(await verifyCheckout(user.id, { reference })).toMatchObject({ status: "pending" });
    expect((await getEntitlements(user.id)).plan.tier).toBe("FREE");

    const paidAt = new Date("2026-12-01T10:00:00Z");
    stub.transactions.set(
      reference,
      transaction({
        reference,
        amount: 1_500_000,
        paid_at: paidAt.toISOString(),
        customer: customerOf(user.email),
      }),
    );
    expect(await verifyCheckout(user.id, { reference })).toMatchObject({ status: "paid" });
    const after = await sub(user.id);
    expect(after).toMatchObject({
      plan: "PRO",
      status: "ACTIVE",
      provider: "paystack",
      authorizationCode: "AUTH_test",
      cancelAtPeriodEnd: false,
    });
    expect(after.currentPeriodStart?.toISOString()).toBe(paidAt.toISOString());
    expect(after.currentPeriodEnd?.toISOString()).toBe("2027-01-01T10:00:00.000Z");
    expect(await db().payment.findUniqueOrThrow({ where: { reference } })).toMatchObject({
      status: "SUCCEEDED",
      channel: "card",
    });

    // Checking again, or the webhook arriving too, changes nothing.
    expect(await verifyCheckout(user.id, { reference })).toMatchObject({ status: "paid" });
    const result = await deliver("charge.success", {
      reference,
      amount: 1_500_000,
      currency: "NGN",
      status: "success",
      customer: customerOf(user.email),
    });
    expect(result.status).toBe(200);
    expect((await sub(user.id)).currentPeriodEnd?.toISOString()).toBe("2027-01-01T10:00:00.000Z");
    expect(await db().payment.count({ where: { userId: user.id } })).toBe(1);
  });

  it("does not grant a plan for an underpayment, a failed payment, or someone else's reference", async () => {
    const user = await newUser();
    const other = await newUser();

    const underpaid = await checkout(user, "PRO");
    stub.transactions.set(
      underpaid,
      transaction({ reference: underpaid, amount: 1000, customer: customerOf(user.email) }),
    );
    expect(await verifyCheckout(user.id, { reference: underpaid })).toMatchObject({
      status: "failed",
    });
    expect((await getEntitlements(user.id)).plan.tier).toBe("FREE");

    const declined = await checkout(user, "PRO");
    stub.transactions.set(
      declined,
      transaction({
        reference: declined,
        amount: 1_500_000,
        status: "failed",
        gateway_response: "Insufficient funds",
      }),
    );
    expect(await verifyCheckout(user.id, { reference: declined })).toEqual({
      status: "failed",
      message: "Insufficient funds",
    });
    expect(await db().payment.findUniqueOrThrow({ where: { reference: declined } })).toMatchObject({
      status: "FAILED",
      failureReason: "Insufficient funds",
    });

    const mine = await checkout(user, "PRO");
    await refused(verifyCheckout(other.id, { reference: mine }), 404, /not found/);
    await refused(verifyCheckout(user.id, { reference: "x" }), 400, /not valid/);
    await refused(verifyCheckout(user.id, { reference: "no/such ref" }), 400, /not valid/);
    expect((await getEntitlements(other.id)).plan.tier).toBe("FREE");
  });

  it("refuses nonsense and no-ops", async () => {
    const user = await newUser();
    await refused(changePlan(user.id, { plan: "GOLD" }), 400, /Choose Free, Pro or Business/);
    await refused(changePlan(user.id, {}), 400, /Choose/);
    await refused(changePlan(user.id, { plan: "FREE" }), 409, /already on the Free plan/);
  });

  it("says so when the plan was never created at the provider, and leaves no payment behind", async () => {
    const user = await newUser();
    await db().plan.update({ where: { tier: "PRO" }, data: { paystackPlanCode: null } });
    try {
      await refused(changePlan(user.id, { plan: "PRO" }), 503, /billing:sync-plans/);
      expect(await db().payment.count({ where: { userId: user.id } })).toBe(0);
    } finally {
      await db().plan.update({ where: { tier: "PRO" }, data: { paystackPlanCode: PRO_CODE } });
    }
  });

  it("marks the payment failed when the provider cannot start it", async () => {
    const user = await newUser();
    stub.failures.set("POST /transaction/initialize", 500);
    try {
      await refused(changePlan(user.id, { plan: "PRO" }), 502, /having trouble/);
    } finally {
      stub.failures.delete("POST /transaction/initialize");
    }
    expect(await db().payment.findMany({ where: { userId: user.id } })).toMatchObject([
      { status: "FAILED" },
    ]);
  });
});

describe("webhooks", () => {
  it("refuses a bad or tampered signature and stores nothing", async () => {
    const before = await db().billingEvent.count();
    const raw = JSON.stringify({ event: "charge.success", data: {} });
    expect((await handleWebhook(raw, { signature: null, legacySignature: null })).status).toBe(401);
    expect(
      (await handleWebhook(raw, { signature: "t=1,v1=k:00", legacySignature: "00" })).status,
    ).toBe(401);
    expect((await deliver("charge.success", {}, { tamper: true })).status).toBe(401);
    expect(await db().billingEvent.count()).toBe(before);
  });

  it("accepts the older signature scheme made with the secret key", async () => {
    const raw = JSON.stringify({ event: "invoice.create", data: {}, nonce: randomUUID() });
    const legacy = createHmac("sha512", "sk_test_stub").update(raw).digest("hex");
    expect(await handleWebhook(raw, { signature: null, legacySignature: legacy })).toMatchObject({
      status: 200,
    });
  });

  it("answers 400 for a signed body that is not an event", async () => {
    const t = Math.floor(Date.now() / 1000);
    const raw = "not json";
    const v1 = createHmac("sha512", WEBHOOK_SECRET).update(`${t}.${raw}`).digest("hex");
    expect(
      await handleWebhook(raw, { signature: `t=${t},v1=k:${v1}`, legacySignature: null }),
    ).toMatchObject({ status: 400 });
  });

  it("applies a delivery once and recognises a repeat byte for byte", async () => {
    const user = await newUser();
    const reference = await checkout(user, "PRO");
    const raw = JSON.stringify({
      event: "charge.success",
      data: {
        reference,
        amount: 1_500_000,
        currency: "NGN",
        status: "success",
        paid_at: new Date().toISOString(),
        customer: customerOf(user.email),
        authorization: { authorization_code: "AUTH_w", reusable: true },
      },
    });
    expect(await redeliver(raw)).toEqual({ status: 200, body: "applied" });
    const first = await sub(user.id);
    expect(first).toMatchObject({ plan: "PRO", authorizationCode: "AUTH_w" });
    expect(await redeliver(raw)).toEqual({ status: 200, body: "Already handled." });
    expect((await sub(user.id)).currentPeriodEnd).toEqual(first.currentPeriodEnd);
    expect(
      await db().billingEvent.count({
        where: {
          type: "charge.success",
          payload: { path: ["data", "reference"], equals: reference },
        },
      }),
    ).toBe(1);
  });

  it("stores a failed delivery, answers with an error so it is sent again, and retries it", async () => {
    const raw = JSON.stringify({
      event: "charge.success",
      data: { reference: `r_${randomUUID()}`, status: "success" /* no amount */ },
    });
    expect(await redeliver(raw)).toMatchObject({ status: 500 });
    const stored = await db().billingEvent.findMany({
      where: { outcome: "failed" },
      orderBy: { receivedAt: "desc" },
      take: 1,
    });
    expect(stored[0]?.error).toBeTruthy();
    expect(await redeliver(raw)).toMatchObject({ status: 500 });
  });

  it("ignores events it has no use for", async () => {
    for (const event of [
      "invoice.create",
      "invoice.update",
      "subscription.expiring_cards",
      "charge.dispute.create",
    ]) {
      expect(await deliver(event, {})).toEqual({ status: 200, body: "ignored" });
    }
    expect(
      await deliver("charge.success", {
        reference: "unknown-1",
        amount: 1,
        currency: "NGN",
        status: "success",
      }),
    ).toEqual({ status: 200, body: "ignored" });
  });

  it("links the subscription whichever arrives first: the announcement or the payment", async () => {
    const early = await newUser();
    const reference = await checkout(early, "PRO");
    // The subscription is announced before the payment is confirmed.
    expect(
      await deliver("subscription.create", {
        subscription_code: "SUB_early",
        email_token: "tok_early",
        plan: { plan_code: PRO_CODE },
        customer: customerOf(early.email),
        authorization: { authorization_code: "AUTH_early", reusable: true },
      }),
    ).toEqual({ status: 200, body: "applied" });
    expect(await sub(early.id)).toMatchObject({ plan: "FREE", pendingSubscriptionId: "SUB_early" });
    await verifyCheckout(early.id, { reference });
    expect(await sub(early.id)).toMatchObject({
      plan: "PRO",
      providerSubscriptionId: "SUB_early",
      providerEmailToken: "tok_early",
      pendingPlan: null,
      pendingSubscriptionId: null,
    });

    const late = await newUser();
    await buy(late, "PRO");
    expect(await sub(late.id)).toMatchObject({ plan: "PRO", providerSubscriptionId: null });
    await deliver("subscription.create", {
      subscription_code: "SUB_late",
      email_token: "tok_late",
      plan: { plan_code: PRO_CODE },
      customer: customerOf(late.email),
    });
    expect(await sub(late.id)).toMatchObject({
      providerSubscriptionId: "SUB_late",
      providerEmailToken: "tok_late",
    });
    expect((await getBillingSummary(late.id)).renews).toBe(true);
  });

  it("extends the plan on a renewal, once per charge, from the end of the paid period", async () => {
    const user = await newUser();
    await buy(user, "PRO");
    const end = new Date("2027-02-01T00:00:00Z");
    await setSub(user.id, {
      start: new Date("2027-01-01T00:00:00Z"),
      end,
      providerSubscriptionId: `SUB_${user.id}`,
    });
    const renewal = {
      reference: `renew_${randomUUID()}`,
      amount: 1_500_000,
      currency: "NGN",
      status: "success",
      paid_at: "2027-01-31T23:00:00Z",
      customer: customerOf(user.email),
      plan: { plan_code: PRO_CODE },
    };
    const raw = JSON.stringify({ event: "charge.success", data: renewal });
    expect(await redeliver(raw)).toEqual({ status: 200, body: "applied" });
    const after = await sub(user.id);
    expect(after.currentPeriodStart?.toISOString()).toBe(end.toISOString());
    expect(after.currentPeriodEnd?.toISOString()).toBe("2027-03-01T00:00:00.000Z");
    expect(after.status).toBe("ACTIVE");

    // Another delivery of the same charge (a new body, the same reference) does not extend again.
    expect(await deliver("charge.success", renewal)).toEqual({ status: 200, body: "ignored" });
    expect((await sub(user.id)).currentPeriodEnd?.toISOString()).toBe("2027-03-01T00:00:00.000Z");
    expect(
      await db().payment.count({
        where: { userId: user.id, kind: "renewal", status: "SUCCEEDED" },
      }),
    ).toBe(1);
  });

  it("records a failed renewal, keeps the plan through the paid period, and shows the reason", async () => {
    const user = await newUser();
    await buy(user, "PRO");
    await deliver("subscription.create", {
      subscription_code: "SUB_fail",
      email_token: "tok_fail",
      plan: { plan_code: PRO_CODE },
      customer: customerOf(user.email),
    });
    const failure = {
      invoice_code: `INV_${randomUUID()}`,
      description: "Card declined by the bank",
      amount: 1_500_000,
      subscription: { subscription_code: "SUB_fail", email_token: "tok_fail" },
      customer: customerOf(user.email),
    };
    expect(await deliver("invoice.payment_failed", failure)).toEqual({
      status: 200,
      body: "applied",
    });
    expect(await sub(user.id)).toMatchObject({ status: "PAST_DUE" });
    expect((await sub(user.id)).lastPaymentFailedAt).not.toBeNull();
    expect((await getEntitlements(user.id)).plan.tier).toBe("PRO");
    const summary = await getBillingSummary(user.id);
    expect(summary.status).toBe("PAST_DUE");
    expect(summary.payments.find((p) => p.status === "FAILED")).toMatchObject({
      failureReason: "Card declined by the bank",
    });
    // The same invoice failing again is not a second payment.
    expect(await deliver("invoice.payment_failed", failure)).toEqual({
      status: 200,
      body: "ignored",
    });
    expect(await db().payment.count({ where: { userId: user.id, status: "FAILED" } })).toBe(1);

    // A later successful renewal clears the problem.
    await deliver("charge.success", {
      reference: `renew_${randomUUID()}`,
      amount: 1_500_000,
      currency: "NGN",
      status: "success",
      customer: customerOf(user.email),
      plan: { plan_code: PRO_CODE },
    });
    expect(await sub(user.id)).toMatchObject({ status: "ACTIVE", lastPaymentFailedAt: null });
  });

  it("follows the provider's own cancellation notices", async () => {
    const user = await newUser();
    await buy(user, "PRO");
    await deliver("subscription.create", {
      subscription_code: "SUB_end",
      email_token: "tok_end",
      plan: { plan_code: PRO_CODE },
      customer: customerOf(user.email),
    });
    await deliver("subscription.not_renew", { subscription_code: "SUB_end" });
    expect(await sub(user.id)).toMatchObject({ cancelAtPeriodEnd: true, status: "ACTIVE" });
    expect((await getEntitlements(user.id)).plan.tier).toBe("PRO");
    await deliver("subscription.disable", { subscription_code: "SUB_end" });
    expect(await sub(user.id)).toMatchObject({ status: "CANCELED", cancelAtPeriodEnd: true });
    // Paid for, so it works until the period ends, and not after.
    expect((await getEntitlements(user.id)).plan.tier).toBe("PRO");
    await setSub(user.id, {
      end: new Date(Date.now() - 1000),
      start: new Date(Date.now() - 31 * DAY),
      status: "CANCELED",
      cancelAtPeriodEnd: true,
    });
    expect((await getEntitlements(user.id)).plan.tier).toBe("FREE");
  });
});

describe("a plan that is not renewed", () => {
  it("keeps working for the grace days after the period ends, then drops to free", async () => {
    const user = await newUser("PRO");
    const day = (d: number) => new Date(Date.now() + d * DAY);
    await setSub(user.id, { start: day(-31), end: day(-1) });
    const grace = await getEntitlements(user.id);
    expect(grace.plan.tier).toBe("PRO");
    expect(grace.standing.inGrace).toBe(true);
    const summary = await getBillingSummary(user.id);
    expect(summary.plan).toBe("PRO");
    expect(summary.graceEndsAt).not.toBeNull();

    await setSub(user.id, { start: day(-36), end: day(-6) });
    const lapsed = await getEntitlements(user.id);
    expect(lapsed.plan.tier).toBe("FREE");
    const after = await getBillingSummary(user.id);
    expect([after.plan, after.subscribedPlan]).toEqual(["FREE", "PRO"]);
    expect(await jobPriority(user.id)).toBe(10);
  });
});

describe("changing plan", () => {
  it("upgrades through a new checkout, then cancels the subscription it replaces", async () => {
    const user = await newUser();
    await buy(user, "PRO");
    await deliver("subscription.create", {
      subscription_code: "SUB_old",
      email_token: "tok_old",
      plan: { plan_code: PRO_CODE },
      customer: customerOf(user.email),
    });
    const before = callsTo("POST", "/subscription/disable").length;
    await buy(user, "BUSINESS");
    const after = await sub(user.id);
    expect(after).toMatchObject({
      plan: "BUSINESS",
      providerSubscriptionId: null,
      supersededSubscriptionId: null, // settled straight away
      cancelAtPeriodEnd: false,
    });
    const disables = callsTo("POST", "/subscription/disable").slice(before);
    expect(disables.map((c) => c.body)).toEqual([{ code: "SUB_old", token: "tok_old" }]);
    // The new plan's own subscription is then announced.
    await deliver("subscription.create", {
      subscription_code: "SUB_new",
      email_token: "tok_new",
      plan: { plan_code: BUSINESS_CODE },
      customer: customerOf(user.email),
    });
    expect(await sub(user.id)).toMatchObject({ providerSubscriptionId: "SUB_new" });
    expect(await jobPriority(user.id)).toBe(1);
  });

  it("keeps trying to cancel a replaced subscription when the provider is down, and stops when refused", async () => {
    const user = await newUser();
    await setSub(user.id, { plan: "BUSINESS" });
    await db().subscription.update({
      where: { userId: user.id },
      data: { supersededSubscriptionId: "SUB_gone", supersededEmailToken: "tok_gone" },
    });
    stub.failures.set("POST /subscription/disable", 503);
    await settleSuperseded(user.id);
    expect((await sub(user.id)).supersededSubscriptionId).toBe("SUB_gone");
    await advanceBilling();
    expect((await sub(user.id)).supersededSubscriptionId).toBe("SUB_gone");

    stub.failures.set("POST /subscription/disable", 404); // already cancelled there
    await settleSuperseded(user.id);
    stub.failures.delete("POST /subscription/disable");
    expect((await sub(user.id)).supersededSubscriptionId).toBeNull();
  });

  it("books a downgrade for the end of the period, charging nothing now", async () => {
    const user = await newUser();
    await buy(user, "BUSINESS");
    await deliver("subscription.create", {
      subscription_code: "SUB_biz",
      email_token: "tok_biz",
      plan: { plan_code: BUSINESS_CODE },
      customer: customerOf(user.email),
    });
    const periodEnd = (await sub(user.id)).currentPeriodEnd!;
    const initializes = callsTo("POST", "/transaction/initialize").length;

    const result = await changePlan(user.id, { plan: "PRO" });
    expect(result).toEqual({
      action: "scheduled",
      plan: "PRO",
      effectiveAt: periodEnd.toISOString(),
    });
    expect(callsTo("POST", "/transaction/initialize")).toHaveLength(initializes);

    const created = callsTo("POST", "/subscription").at(-1);
    expect(created?.body).toMatchObject({
      plan: PRO_CODE,
      authorization: "AUTH_test",
      start_date: periodEnd.toISOString(),
    });
    expect(callsTo("POST", "/subscription/disable").at(-1)?.body).toEqual({
      code: "SUB_biz",
      token: "tok_biz",
    });

    // Still on Business until the period ends.
    const booked = await sub(user.id);
    expect(booked).toMatchObject({
      plan: "BUSINESS",
      pendingPlan: "PRO",
      providerSubscriptionId: null,
      supersededSubscriptionId: null,
    });
    const summary = await getBillingSummary(user.id);
    expect([summary.plan, summary.pendingPlan, summary.renews]).toEqual(["BUSINESS", "PRO", true]);

    // When the cheaper plan's first charge arrives, it takes over.
    await setSub(user.id, {
      plan: "BUSINESS",
      start: new Date(periodEnd.getTime() - 30 * DAY),
      end: periodEnd,
    });
    const renewal = await deliver("charge.success", {
      reference: `renew_${randomUUID()}`,
      amount: 500_000,
      currency: "NGN",
      status: "success",
      paid_at: periodEnd.toISOString(),
      customer: customerOf(user.email),
      plan: { plan_code: PRO_CODE },
    });
    expect(renewal).toEqual({ status: 200, body: "applied" });
    expect(await sub(user.id)).toMatchObject({
      plan: "PRO",
      pendingPlan: null,
      pendingSubscriptionId: null,
      providerSubscriptionId: booked.pendingSubscriptionId,
      providerEmailToken: booked.pendingEmailToken,
      cancelAtPeriodEnd: false,
    });
    expect(booked.pendingSubscriptionId).toBeTruthy();
    expect((await getEntitlements(user.id)).plan.tier).toBe("PRO");
  });

  it("refuses to book a downgrade it cannot honour, without calling the provider", async () => {
    const user = await newUser("BUSINESS");
    await setSub(user.id, { plan: "BUSINESS", authorizationCode: null });
    const before = stub.calls.length;
    await refused(
      changePlan(user.id, { plan: "PRO" }),
      409,
      /can't be charged automatically later/,
    );
    expect(stub.calls).toHaveLength(before);
    expect((await sub(user.id)).pendingPlan).toBeNull();
  });

  it("lets someone change their mind about a booked downgrade", async () => {
    const user = await newUser();
    await buy(user, "BUSINESS");
    await changePlan(user.id, { plan: "PRO" });
    const pending = (await sub(user.id)).pendingSubscriptionId!;
    expect(pending).toBeTruthy();
    expect(await changePlan(user.id, { plan: "BUSINESS" })).toEqual({ action: "kept" });
    expect(await sub(user.id)).toMatchObject({
      plan: "BUSINESS",
      pendingPlan: null,
      pendingSubscriptionId: null,
    });
    expect(callsTo("POST", "/subscription/disable").at(-1)?.body).toMatchObject({ code: pending });
  });
});

describe("cancelling and resuming", () => {
  it("stops renewal at the provider, keeps the plan to the period end, and can be taken back", async () => {
    const user = await newUser();
    await buy(user, "PRO");
    await deliver("subscription.create", {
      subscription_code: "SUB_cancel",
      email_token: "tok_cancel",
      plan: { plan_code: PRO_CODE },
      customer: customerOf(user.email),
    });
    const end = (await sub(user.id)).currentPeriodEnd!;

    const result = await cancelSubscription(user.id);
    expect(result).toEqual({ action: "canceled", accessUntil: end.toISOString() });
    expect(callsTo("POST", "/subscription/disable").at(-1)?.body).toEqual({
      code: "SUB_cancel",
      token: "tok_cancel",
    });
    expect(await sub(user.id)).toMatchObject({ cancelAtPeriodEnd: true, plan: "PRO" });
    expect((await getEntitlements(user.id)).plan.tier).toBe("PRO");
    const summary = await getBillingSummary(user.id);
    expect([summary.cancelAtPeriodEnd, summary.renews]).toEqual([true, false]);
    await refused(cancelSubscription(user.id), 409, /already cancelled/);

    await resumeSubscription(user.id);
    expect(callsTo("POST", "/subscription/enable").at(-1)?.body).toEqual({
      code: "SUB_cancel",
      token: "tok_cancel",
    });
    expect(await sub(user.id)).toMatchObject({ cancelAtPeriodEnd: false, status: "ACTIVE" });
    await refused(resumeSubscription(user.id), 409, /no cancelled plan/);
  });

  it("treats choosing Free as a cancellation", async () => {
    const user = await newUser();
    await buy(user, "PRO");
    expect(await changePlan(user.id, { plan: "FREE" })).toMatchObject({ action: "canceled" });
    expect((await sub(user.id)).cancelAtPeriodEnd).toBe(true);
  });

  it("changes nothing locally when the provider cannot be reached", async () => {
    const user = await newUser();
    await buy(user, "PRO");
    await deliver("subscription.create", {
      subscription_code: "SUB_down",
      email_token: "tok_down",
      plan: { plan_code: PRO_CODE },
      customer: customerOf(user.email),
    });
    stub.failures.set("POST /subscription/disable", 500);
    try {
      await refused(cancelSubscription(user.id), 502, /having trouble/);
    } finally {
      stub.failures.delete("POST /subscription/disable");
    }
    expect((await sub(user.id)).cancelAtPeriodEnd).toBe(false);
  });

  it("explains a one-off payment that has nothing to resume or update", async () => {
    const user = await newUser();
    await buy(user, "PRO"); // no subscription was ever announced
    await cancelSubscription(user.id);
    await refused(resumeSubscription(user.id), 409, /no automatic renewal to turn back on/);
    await refused(getPaymentMethodLink(user.id), 409, /no automatic renewal/);
    const free = await newUser();
    await refused(cancelSubscription(free.id), 409, /nothing to cancel/);
  });

  it("gives a link to change the card", async () => {
    const user = await newUser();
    await buy(user, "PRO");
    await deliver("subscription.create", {
      subscription_code: "SUB_card",
      email_token: "tok_card",
      plan: { plan_code: PRO_CODE },
      customer: customerOf(user.email),
    });
    expect(await getPaymentMethodLink(user.id)).toEqual({ url: `${stub.url}/manage/card` });
  });
});

describe("limits are enforced on the server", () => {
  it("limits projects, ignoring deleted ones", async () => {
    const user = await newUser();
    for (let i = 0; i < 3; i += 1) await makeProject(user.id);
    await refused(assertCanStartUpload(user.id, 1000), 402, /includes 3 projects and you have 3/);
    const gone = await makeProject(user.id, { deleted: true });
    expect(gone.deletedAt).not.toBeNull();
    await refused(assertCanStartUpload(user.id, 1000), 402, /3 projects/); // still full
    await db().project.updateMany({ where: { userId: user.id }, data: { deletedAt: new Date() } });
    await assertCanStartUpload(user.id, 1000); // nothing live: room again
    const business = await newUser("BUSINESS");
    for (let i = 0; i < 4; i += 1) await makeProject(business.id);
    await assertCanStartUpload(business.id, 1000);
  });

  it("limits storage, counting videos that are only waiting to be purged", async () => {
    const user = await newUser();
    await makeProject(user.id, { sizeBytes: 1.9 * GB, deleted: true });
    await refused(assertCanStartUpload(user.id, 0.2 * GB), 402, /2\.0 GB of storage/);
    await assertCanStartUpload(user.id, 0.05 * GB);
    const summary = await getBillingSummary(user.id);
    expect(summary.usage.find((u) => u.meter === "storage")?.used).toBeGreaterThan(1.8 * GB);
  });

  it("limits upload minutes, and the length of one video", async () => {
    const user = await newUser();
    await ledger(user.id, "VIDEO_MS", 29 * 60_000);
    await assertCanStartUpload(user.id, 1000);
    await refused(assertVideoFits(user.id, 2 * 60_000), 402, /30 minutes of video uploads/);
    await assertVideoFits(user.id, 30_000);
    await ledger(user.id, "VIDEO_MS", 60_000);
    await refused(assertCanStartUpload(user.id, 1000), 402, /used them all/);

    const long = await newUser();
    await refused(assertVideoFits(long.id, 21 * 60_000), 402, /up to 20 minutes/);
    await assertVideoFits((await newUser("PRO")).id, 21 * 60_000);
  });

  it("counts only the current period", async () => {
    const user = await newUser();
    await ledger(user.id, "EXPORT", 5, 45); // last month or before
    await assertCanExport(user.id, { files: 1, clipsPerFile: 1, resolution: "720p", formats: [] });
    await ledger(user.id, "EXPORT", 5, 0);
    await refused(
      assertCanExport(user.id, { files: 1, clipsPerFile: 1, resolution: "720p", formats: [] }),
      402,
      /5 exports each month/,
    );
  });

  it("counts work that is still running, so a burst cannot all pass the same check", async () => {
    const user = await newUser();
    const project = await makeProject(user.id, { durationMs: 60_000 });
    await ledger(user.id, "ANALYSIS", 4);
    await assertCanAnalyze(user.id, 60_000, 10);
    await db().videoAnalysis.create({
      data: { sourceVideoId: project.sourceVideo!.id, status: "RUNNING", options: { maxClips: 8 } },
    });
    await refused(assertCanAnalyze(user.id, 60_000, 10), 402, /5 AI analyses/);

    const exports = await newUser();
    const p = await makeProject(exports.id);
    await ledger(exports.id, "EXPORT", 4);
    await db().export.create({
      data: {
        compositionId: p.compositions[0]!.id,
        resolution: "720p",
        compositionVersion: 0,
        requestHash: randomUUID(),
        status: "PENDING",
      },
    });
    await refused(
      assertCanExport(exports.id, { files: 1, clipsPerFile: 1, resolution: "720p", formats: [] }),
      402,
      /exports/,
    );
  });

  it("limits AI analysis by count and minutes, and asks for no more clips than are left", async () => {
    const user = await newUser();
    await ledger(user.id, "CLIP_SUGGESTED", 15);
    expect(await assertCanAnalyze(user.id, 60_000, 10)).toEqual({ maxClips: 5 });
    expect(await assertCanAnalyze(user.id, 60_000, 3)).toEqual({ maxClips: 3 });
    await ledger(user.id, "CLIP_SUGGESTED", 5);
    await refused(assertCanAnalyze(user.id, 60_000, 3), 402, /20 AI clip suggestions/);

    const minutes = await newUser();
    await ledger(minutes.id, "TRANSCRIPTION_MS", 29 * 60_000);
    await assertCanAnalyze(minutes.id, 60_000, 5);
    await refused(assertCanAnalyze(minutes.id, 2 * 60_000, 5), 402, /minutes of video analysis/);

    const business = await newUser("BUSINESS");
    expect((await assertCanAnalyze(business.id, 60_000, 10)).maxClips).toBe(10);
  });

  it("limits renders: count, and the size asked for. Previews are free.", async () => {
    const user = await newUser();
    const base = {
      count: 1,
      resolution: "720p",
      sourceShortEdge: 720,
      preview: false,
      formats: [],
    };
    await assertCanRender(user.id, base);
    await refused(
      assertCanRender(user.id, { ...base, resolution: "1080p" }),
      402,
      /1080p needs a higher plan.*goes up to 720p/,
    );
    await refused(
      assertCanRender(user.id, { ...base, resolution: "source", sourceShortEdge: 1080 }),
      402,
      /Original-size output/,
    );
    await assertCanRender(user.id, { ...base, resolution: "source", sourceShortEdge: 480 });
    await assertCanRender(user.id, { ...base, resolution: "480p" });
    await ledger(user.id, "RENDER", 20);
    await refused(assertCanRender(user.id, base), 402, /20 rendered clips/);
    await assertCanRender(user.id, { ...base, preview: true, resolution: "480p" });

    await assertCanRender((await newUser("PRO")).id, { ...base, resolution: "1080p" });
  });

  it("limits export quality, clips per file, and the styling a plan includes", async () => {
    const free = await newUser();
    const ok = { files: 1, clipsPerFile: 3, resolution: "720p", formats: [] };
    await assertCanExport(free.id, ok);
    await refused(
      assertCanExport(free.id, { ...ok, clipsPerFile: 4 }),
      402,
      /at most 3 clips in one export/,
    );
    await refused(assertCanExport(free.id, { ...ok, resolution: "1080p" }), 402, /goes up to 720p/);

    const pro = await newUser("PRO");
    await assertCanExport(pro.id, { ...ok, resolution: "1080p", clipsPerFile: 20 });
    await refused(assertCanExport(pro.id, { ...ok, resolution: "2160p" }), 402, /goes up to 1080p/);
    const business = await newUser("BUSINESS");
    await assertCanExport(business.id, { ...ok, resolution: "2160p", clipsPerFile: 100 });

    const preset = {
      aspect: "9:16",
      reframe: "smart",
      focusX: 0.5,
      focusY: 0.5,
      captions: captionPreset("modern", "top"),
    } as const;
    const custom = { ...preset, captions: { ...captionPreset("modern"), color: "#ff00ff" } };
    const manual = { ...preset, reframe: "manual" } as const;
    await assertCanExport(free.id, { ...ok, formats: [preset] });
    await refused(
      assertCanExport(free.id, { ...ok, formats: [custom] }),
      402,
      /Customised captions/,
    );
    await assertCanExport(pro.id, { ...ok, formats: [custom] });
    await refused(
      assertCanExport(pro.id, { ...ok, formats: [manual] }),
      402,
      /Placing the crop by hand/,
    );
    await assertCanExport(business.id, {
      ...ok,
      formats: [custom, manual, { ...preset, reframe: "blur" }],
    });
  });

  it("checks styling when the editor saves, but only what is being changed", async () => {
    const free = await getEntitlements((await newUser()).id);
    const business = await getEntitlements((await newUser("BUSINESS")).id);
    const styled = { ...captionPreset("modern"), color: "#ff00ff" };
    const existing = new Map([["clip-1", { captionSettings: styled, framing: null }]]);
    // Trimming a clip that already has custom styling, after a downgrade: allowed.
    assertSaveAllowed(free, [{ id: "clip-1", captionSettings: styled }], existing);
    // Changing the styling, or adding it to another clip: refused.
    expect(() =>
      assertSaveAllowed(
        free,
        [{ id: "clip-1", captionSettings: { ...styled, color: "#00ff00" } }],
        existing,
      ),
    ).toThrow(/Customised captions/);
    expect(() => assertSaveAllowed(free, [{ captionSettings: styled }], existing)).toThrow(
      /Customised captions/,
    );
    expect(() =>
      assertSaveAllowed(
        free,
        [{ framing: { reframe: "manual", focusX: 0.2, focusY: 0.5 } }],
        existing,
      ),
    ).toThrow(/by hand/);
    assertSaveAllowed(
      free,
      [
        { captionSettings: captionPreset("karaoke") },
        { framing: { reframe: "smart", focusX: 0.5, focusY: 0.5 } },
      ],
      existing,
    );
    assertSaveAllowed(
      business,
      [
        { captionSettings: { ...styled, color: "#00ff00" } },
        { framing: { reframe: "blur", focusX: 0.5, focusY: 0.5 } },
      ],
      existing,
    );
  });

  it("gives faster queues to higher plans", async () => {
    expect(await jobPriority((await newUser()).id)).toBe(10);
    expect(await jobPriority((await newUser("PRO")).id)).toBe(5);
    expect(await jobPriority((await newUser("BUSINESS")).id)).toBe(1);
  });
});

describe("usage is counted once, however often a job is retried", () => {
  it("writes one ledger entry per key", async () => {
    const user = await newUser();
    const entry = {
      userId: user.id,
      projectId: null,
      kind: "EXPORT" as const,
      quantity: 1,
      key: `export:${randomUUID()}`,
    };
    await recordUsage(entry);
    await recordUsage(entry);
    await recordUsage({ ...entry, quantity: 5 });
    const rows = await db().usageRecord.findMany({ where: { userId: user.id } });
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.quantity)).toBe(1);
  });
});

describe("the lock that keeps checks and creation together", () => {
  it("runs two requests for one person one after the other, and different people together", async () => {
    const a = randomUUID();
    const b = randomUUID();
    const order: string[] = [];
    const slow = (name: string, user: string) =>
      withUserLock(user, async () => {
        order.push(`${name}:start`);
        await new Promise((r) => setTimeout(r, 150));
        order.push(`${name}:end`);
      });
    await Promise.all([slow("one", a), slow("two", a)]);
    expect(order.slice(0, 2)).toEqual([
      `${order[0]!.split(":")[0]}:start`,
      `${order[0]!.split(":")[0]}:end`,
    ]);
    order.length = 0;
    await Promise.all([slow("x", a), slow("y", b)]);
    expect(order.slice(0, 2).every((e) => e.endsWith(":start"))).toBe(true);
  });

  it("releases the lock when the work fails", async () => {
    const user = randomUUID();
    await expect(withUserLock(user, async () => Promise.reject(new Error("boom")))).rejects.toThrow(
      "boom",
    );
    expect(await withUserLock(user, async () => "again")).toBe("again");
  });
});

describe("the billing summary", () => {
  it("shows plan, usage in order, plans on offer and payments", async () => {
    const user = await newUser();
    await buy(user, "PRO");
    await makeProject(user.id);
    const summary = await getBillingSummary(user.id);
    expect(summary).toMatchObject({
      plan: "PRO",
      status: "ACTIVE",
      paidPeriod: true,
      cancelAtPeriodEnd: false,
      provider: { configured: true, name: "paystack", testMode: true },
    });
    expect(summary.usage.map((u) => u.meter)).toEqual([
      "projects",
      "uploadMinutes",
      "processedMinutes",
      "analyses",
      "aiClips",
      "renders",
      "exports",
      "storage",
    ]);
    expect(summary.usage[0]).toMatchObject({ used: 1, limit: 30 });
    expect(summary.plans.map((p) => [p.tier, p.purchasable])).toEqual([
      ["FREE", true],
      ["PRO", true],
      ["BUSINESS", true],
    ]);
    expect(summary.payments).toMatchObject([{ plan: "PRO", status: "SUCCEEDED" }]);
    // Nothing secret reaches the page.
    expect(JSON.stringify(summary)).not.toMatch(/AUTH_|tok|email_token|authorization/i);
  });
});

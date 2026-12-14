import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  METER_LIMIT,
  changePlanRequestSchema,
  planRank,
  verifyCheckoutSchema,
  type BillingSummary,
  type PaymentView,
  type PlanTier,
} from "@clipping/shared";
import { Prisma, type Payment, type Subscription } from "../../generated/prisma/client";
import { billingEnabled } from "./enabled";
import { getDb } from "../db";
import { getEnv } from "../env";
import { AppError } from "../errors";
import { getEntitlements } from "./entitlements";
import { addMonths } from "./period";
import {
  billingConfigured,
  billingTestMode,
  paystack,
  ProviderError,
  subscriptionSchema,
  transactionSchema,
  verifyWebhook,
  type PaystackTransaction,
  type WebhookHeaders,
} from "./paystack";
import { listPlans, toPlanView } from "./plans";
import { measureUsage, toUsageLines } from "./usage";

const invalid = (message: string) => new AppError("invalid_request", message, 400);
const conflict = (message: string) => new AppError("conflict", message, 409);

// --- reading ------------------------------------------------------------------------------

const toPaymentView = (p: Payment): PaymentView => ({
  id: p.id,
  reference: p.reference,
  plan: p.plan,
  status: p.status,
  amountMinor: p.amountMinor,
  currency: p.currency,
  channel: p.channel,
  failureReason: p.failureReason,
  paidAt: p.paidAt?.toISOString() ?? null,
  createdAt: p.createdAt.toISOString(),
});

async function getSubscription(userId: string): Promise<Subscription> {
  const row = await getDb().subscription.findUnique({ where: { userId } });
  if (!row) throw new Error(`No subscription record for ${userId}.`);
  return row;
}

export async function getBillingSummary(userId: string): Promise<BillingSummary> {
  const [entitlements, sub, plans, payments] = await Promise.all([
    getEntitlements(userId),
    getSubscription(userId),
    listPlans(),
    getDb().payment.findMany({
      where: { userId, status: { not: "PENDING" } },
      orderBy: { createdAt: "desc" },
      take: 20,
    }),
  ]);
  const measures = await measureUsage(userId, entitlements.period);
  const configured = billingConfigured();
  return {
    plan: entitlements.plan.tier,
    subscribedPlan: sub.plan,
    status: sub.status,
    periodStart: entitlements.period.start.toISOString(),
    periodEnd: (entitlements.period.paid
      ? (sub.currentPeriodEnd ?? entitlements.period.end)
      : entitlements.period.end
    ).toISOString(),
    paidPeriod: entitlements.period.paid,
    cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
    renews:
      !sub.cancelAtPeriodEnd && Boolean(sub.providerSubscriptionId ?? sub.pendingSubscriptionId),
    pendingPlan: sub.pendingPlan,
    graceEndsAt: entitlements.standing.inGrace
      ? (entitlements.standing.graceEndsAt?.toISOString() ?? null)
      : null,
    usage: toUsageLines(measures, (meter) => {
      const limit = entitlements.limits[METER_LIMIT[meter]];
      return typeof limit === "number" ? limit : null;
    }),
    plans: plans.map((plan) => toPlanView(plan, configured)),
    payments: payments.map(toPaymentView),
    provider: { configured, name: "paystack", testMode: billingTestMode() },
  };
}

// --- helpers ------------------------------------------------------------------------------

async function userEmail(userId: string): Promise<string> {
  const user = await getDb().user.findUniqueOrThrow({
    where: { id: userId },
    select: { email: true },
  });
  return user.email;
}

async function planByCode(code: string | null | undefined) {
  if (!code) return null;
  return getDb().plan.findFirst({ where: { paystackPlanCode: code } });
}

function requireProvider() {
  if (!billingConfigured()) {
    throw new AppError("not_configured", "Payments aren't set up on this server yet.", 503);
  }
}

const newReference = () => `clp_${randomUUID().replaceAll("-", "")}`;

// --- starting a payment -------------------------------------------------------------------

export type ChangeResult =
  | { action: "checkout"; url: string; reference: string }
  | { action: "scheduled"; plan: PlanTier; effectiveAt: string }
  | { action: "canceled"; accessUntil: string | null }
  | { action: "kept" };

/** Moves a person to another plan: a payment for a higher one, a booked change for a lower one. */
export async function changePlan(userId: string, input: unknown): Promise<ChangeResult> {
  const parsed = changePlanRequestSchema.safeParse(input);
  if (!parsed.success) throw invalid("Choose Free, Pro or Business.");
  const target = parsed.data.plan;
  const [entitlements, sub] = await Promise.all([getEntitlements(userId), getSubscription(userId)]);
  const current = entitlements.plan.tier;

  if (target === current) {
    if (sub.pendingPlan) {
      await dropPendingSubscription(sub);
      return { action: "kept" };
    }
    throw conflict(
      sub.cancelAtPeriodEnd
        ? `Your ${entitlements.plan.name} plan is cancelled and ends on ${sub.currentPeriodEnd?.toDateString()}. Resume it instead.`
        : `You are already on the ${entitlements.plan.name} plan.`,
    );
  }
  if (target === "FREE") return cancelSubscription(userId);
  if (planRank(target) > planRank(current)) return startCheckout(userId, target);
  return scheduleDowngrade(userId, sub, target);
}

async function startCheckout(
  userId: string,
  target: Exclude<PlanTier, "FREE">,
): Promise<ChangeResult> {
  requireProvider();
  const plan = (await listPlans()).find((p) => p.tier === target);
  if (!plan || !plan.paystackPlanCode) {
    throw new AppError(
      "not_configured",
      `The ${plan?.name ?? target} plan has not been created at the payment provider yet. Run "pnpm billing:sync-plans".`,
      503,
    );
  }
  const reference = newReference();
  const email = await userEmail(userId);
  await getDb().payment.create({
    data: {
      userId,
      reference,
      plan: target,
      kind: "checkout",
      amountMinor: plan.priceMinor,
      currency: plan.currency,
    },
  });
  try {
    const started = await paystack.initializeTransaction({
      email,
      amountMinor: plan.priceMinor,
      currency: plan.currency,
      reference,
      plan: plan.paystackPlanCode,
      callbackUrl: new URL(
        `/dashboard/billing?reference=${reference}`,
        getEnv().APP_URL,
      ).toString(),
      metadata: { userId, plan: target, kind: "checkout" },
    });
    return { action: "checkout", url: started.authorization_url, reference };
  } catch (error) {
    await getDb().payment.updateMany({
      where: { reference, status: "PENDING" },
      data: { status: "FAILED", failureReason: "The checkout could not be started." },
    });
    throw error;
  }
}

// --- confirming a payment -----------------------------------------------------------------

const paidAtOf = (tx: PaystackTransaction) => {
  const parsed = tx.paid_at ? new Date(tx.paid_at) : new Date();
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
};

/**
 * Applies a successful checkout payment. Safe to call twice (the browser's return and the
 * webhook both do): only the call that flips the payment to SUCCEEDED changes anything.
 */
async function completeCheckout(payment: Payment, tx: PaystackTransaction): Promise<boolean> {
  const paidAt = paidAtOf(tx);
  return getDb().$transaction(async (t) => {
    const { count } = await t.payment.updateMany({
      where: { id: payment.id, status: { not: "SUCCEEDED" } },
      data: {
        status: "SUCCEEDED",
        paidAt,
        channel: tx.channel ?? null,
        providerTransactionId: tx.id === undefined ? null : String(tx.id),
        failureReason: null,
      },
    });
    if (count === 0) return false;
    const sub = await t.subscription.findUniqueOrThrow({ where: { userId: payment.userId } });
    // A subscription for this plan may have been announced before the payment was confirmed.
    const adopt = sub.pendingPlan === payment.plan && sub.pendingSubscriptionId !== null;
    const replaced = sub.providerSubscriptionId;
    const reusable =
      tx.authorization?.reusable === true ? tx.authorization.authorization_code : null;
    await t.subscription.update({
      where: { id: sub.id },
      data: {
        plan: payment.plan,
        status: "ACTIVE",
        provider: "paystack",
        providerCustomerId: tx.customer?.customer_code ?? sub.providerCustomerId,
        authorizationCode: reusable ?? sub.authorizationCode,
        currentPeriodStart: paidAt,
        currentPeriodEnd: addMonths(paidAt, 1),
        cancelAtPeriodEnd: false,
        lastPaymentFailedAt: null,
        providerSubscriptionId: adopt ? sub.pendingSubscriptionId : null,
        providerEmailToken: adopt ? sub.pendingEmailToken : null,
        pendingPlan: null,
        pendingSubscriptionId: null,
        pendingEmailToken: null,
        // The subscription this one replaces is cancelled once the new plan is paid for.
        supersededSubscriptionId: replaced ?? sub.supersededSubscriptionId,
        supersededEmailToken: replaced ? sub.providerEmailToken : sub.supersededEmailToken,
      },
    });
    return true;
  });
}

/** Does the paid amount cover what was asked? (Paystack bills the plan's own amount.) */
const covers = (payment: Payment, tx: PaystackTransaction) =>
  tx.amount >= payment.amountMinor && tx.currency === payment.currency;

export interface VerifyResult {
  status: "paid" | "pending" | "failed";
  message: string;
}

/**
 * The person came back from the payment page: ask the provider what happened, never trusting
 * the address they came back to. Grants the plan only for a verified successful payment.
 */
export async function verifyCheckout(userId: string, input: unknown): Promise<VerifyResult> {
  const parsed = verifyCheckoutSchema.safeParse(input);
  if (!parsed.success) throw invalid("That payment reference is not valid.");
  const payment = await getDb().payment.findFirst({
    where: { reference: parsed.data.reference, userId, kind: "checkout" },
  });
  if (!payment) throw new AppError("not_found", "That payment was not found.", 404);
  if (payment.status === "SUCCEEDED") return { status: "paid", message: "Payment received." };

  requireProvider();
  const tx = await paystack.verifyTransaction(payment.reference);
  if (tx.reference !== payment.reference) throw conflict("The payment does not match.");
  if (tx.status === "success") {
    if (!covers(payment, tx)) {
      await failPayment(payment, "The amount paid does not match the plan price.");
      return { status: "failed", message: "The amount paid does not match the plan price." };
    }
    await completeCheckout(payment, tx);
    await settleSuperseded(userId);
    return { status: "paid", message: "Payment received. Your plan is active." };
  }
  if (tx.status === "failed" || tx.status === "abandoned" || tx.status === "reversed") {
    const reason = tx.gateway_response || "The payment was not completed.";
    await failPayment(payment, reason);
    return { status: "failed", message: reason };
  }
  return { status: "pending", message: "The payment has not been confirmed yet." };
}

async function failPayment(payment: Payment, reason: string) {
  await getDb().payment.updateMany({
    where: { id: payment.id, status: "PENDING" },
    data: { status: "FAILED", failureReason: reason },
  });
}

// --- cancelling, resuming, downgrading ----------------------------------------------------

async function disableAtProvider(code: string | null, token: string | null) {
  if (code && token) await paystack.disableSubscription(code, token);
}

/** Ends renewal. Access carries on until the end of the period that was paid for. */
export async function cancelSubscription(userId: string): Promise<ChangeResult> {
  const sub = await getSubscription(userId);
  const { plan, standing } = await getEntitlements(userId);
  if (plan.tier === "FREE" || standing.inGrace) {
    if (!sub.providerSubscriptionId && !sub.pendingSubscriptionId) {
      throw conflict("You are on the Free plan, so there is nothing to cancel.");
    }
  }
  if (sub.cancelAtPeriodEnd) throw conflict("This plan is already cancelled.");
  await disableAtProvider(sub.providerSubscriptionId, sub.providerEmailToken);
  await disableAtProvider(sub.pendingSubscriptionId, sub.pendingEmailToken);
  await getDb().subscription.update({
    where: { id: sub.id },
    data: {
      cancelAtPeriodEnd: true,
      pendingPlan: null,
      pendingSubscriptionId: null,
      pendingEmailToken: null,
    },
  });
  return { action: "canceled", accessUntil: sub.currentPeriodEnd?.toISOString() ?? null };
}

/** Takes back a cancellation while the paid period is still running. */
export async function resumeSubscription(userId: string): Promise<void> {
  const sub = await getSubscription(userId);
  const { plan } = await getEntitlements(userId);
  if (!sub.cancelAtPeriodEnd || plan.tier === "FREE") {
    throw conflict("There is no cancelled plan to resume.");
  }
  if (!sub.providerSubscriptionId || !sub.providerEmailToken) {
    throw conflict(
      "This plan was paid for once and has no automatic renewal to turn back on. Choose the plan again when it ends.",
    );
  }
  requireProvider();
  await paystack.enableSubscription(sub.providerSubscriptionId, sub.providerEmailToken);
  await getDb().subscription.update({
    where: { id: sub.id },
    data: { cancelAtPeriodEnd: false, status: "ACTIVE" },
  });
}

async function dropPendingSubscription(sub: Subscription) {
  await disableAtProvider(sub.pendingSubscriptionId, sub.pendingEmailToken);
  await getDb().subscription.update({
    where: { id: sub.id },
    data: { pendingPlan: null, pendingSubscriptionId: null, pendingEmailToken: null },
  });
}

/** Books a cheaper plan to start when the paid period ends. Nothing is charged now. */
async function scheduleDowngrade(
  userId: string,
  sub: Subscription,
  target: Exclude<PlanTier, "FREE">,
): Promise<ChangeResult> {
  requireProvider();
  const periodEnd = sub.currentPeriodEnd;
  const plan = (await listPlans()).find((p) => p.tier === target);
  if (!plan?.paystackPlanCode) {
    throw new AppError(
      "not_configured",
      `The ${target} plan has not been created at the payment provider yet.`,
      503,
    );
  }
  if (!sub.authorizationCode || !periodEnd) {
    // Paystack can only start the new plan from a payment method that can be charged again.
    throw conflict(
      `Your payment method can't be charged automatically later, so the change can't be booked. Cancel your plan, then choose ${plan.name} when it ends${periodEnd ? ` on ${periodEnd.toDateString()}` : ""}.`,
    );
  }
  if (sub.pendingSubscriptionId) await dropPendingSubscription(sub);
  const created = await paystack.createSubscription({
    customer: sub.providerCustomerId ?? (await userEmail(userId)),
    plan: plan.paystackPlanCode,
    authorization: sub.authorizationCode,
    startDate: periodEnd,
  });
  await getDb().subscription.update({
    where: { id: sub.id },
    data: {
      pendingPlan: target,
      pendingSubscriptionId: created.subscription_code,
      pendingEmailToken: created.email_token ?? null,
      // The current subscription stops renewing: the new one takes over at the period end.
      providerSubscriptionId: null,
      providerEmailToken: null,
      supersededSubscriptionId: sub.providerSubscriptionId ?? sub.supersededSubscriptionId,
      supersededEmailToken: sub.providerSubscriptionId
        ? sub.providerEmailToken
        : sub.supersededEmailToken,
      cancelAtPeriodEnd: false,
    },
  });
  await settleSuperseded(userId);
  return { action: "scheduled", plan: target, effectiveAt: periodEnd.toISOString() };
}

/** A page at the provider where the customer can change the card behind the subscription. */
export async function getPaymentMethodLink(userId: string): Promise<{ url: string }> {
  const sub = await getSubscription(userId);
  const code = sub.providerSubscriptionId ?? sub.pendingSubscriptionId;
  if (!code) throw conflict("There is no automatic renewal to update.");
  requireProvider();
  return { url: await paystack.manageLink(code) };
}

/** Cancels subscriptions that were replaced. Retried by maintenance until the provider agrees. */
export async function settleSuperseded(userId?: string): Promise<void> {
  const rows = await getDb().subscription.findMany({
    where: { supersededSubscriptionId: { not: null }, ...(userId ? { userId } : {}) },
    take: 100,
  });
  for (const sub of rows) {
    if (!sub.supersededSubscriptionId || !sub.supersededEmailToken) {
      await clearSuperseded(sub.id, sub.supersededSubscriptionId);
      continue;
    }
    try {
      await paystack.disableSubscription(sub.supersededSubscriptionId, sub.supersededEmailToken);
      await clearSuperseded(sub.id, sub.supersededSubscriptionId);
    } catch (error) {
      // A refusal (already cancelled, unknown) will not change: stop retrying. Anything else retries.
      if (error instanceof ProviderError && error.refused) {
        console.error(
          `[billing] Provider refused to cancel ${sub.supersededSubscriptionId}: ${error.message}`,
        );
        await clearSuperseded(sub.id, sub.supersededSubscriptionId);
      } else {
        console.error(`[billing] Could not cancel ${sub.supersededSubscriptionId} yet:`, error);
      }
    }
  }
}

async function clearSuperseded(id: string, code: string | null) {
  await getDb().subscription.updateMany({
    where: { id, supersededSubscriptionId: code },
    data: { supersededSubscriptionId: null, supersededEmailToken: null },
  });
}

// --- webhooks -----------------------------------------------------------------------------

const eventSchema = z.looseObject({ event: z.string(), data: z.looseObject({}) });
type Outcome = "applied" | "ignored";

async function findSubscription(ids: {
  code?: string | null;
  customerCode?: string | null;
  email?: string | null;
}) {
  const or: Prisma.SubscriptionWhereInput[] = [];
  if (ids.code) {
    or.push(
      { providerSubscriptionId: ids.code },
      { pendingSubscriptionId: ids.code },
      { supersededSubscriptionId: ids.code },
    );
  }
  if (ids.customerCode) or.push({ providerCustomerId: ids.customerCode });
  if (ids.email) or.push({ user: { email: { equals: ids.email, mode: "insensitive" } } });
  if (or.length === 0) return null;
  return getDb().subscription.findFirst({ where: { OR: or } });
}

async function onChargeSuccess(data: unknown): Promise<Outcome> {
  const tx = transactionSchema.parse(data);
  if (tx.status !== "success") return "ignored";
  const payment = await getDb().payment.findUnique({ where: { reference: tx.reference } });
  if (payment?.kind === "checkout") {
    if (!covers(payment, tx)) {
      await failPayment(payment, "The amount paid does not match the plan price.");
      throw new Error(`Payment ${tx.reference} does not cover the price of ${payment.plan}.`);
    }
    return (await completeCheckout(payment, tx)) ? "applied" : "ignored";
  }
  if (payment) return "ignored"; // a renewal already recorded
  return onRenewalCharge(tx);
}

/** The provider charged a subscription by itself. */
async function onRenewalCharge(tx: PaystackTransaction): Promise<Outcome> {
  const plan = await planByCode(tx.plan);
  if (!plan) return "ignored"; // a charge that is not for one of our plans
  const sub = await findSubscription({
    customerCode: tx.customer?.customer_code,
    email: tx.customer?.email,
  });
  if (!sub) return "ignored";
  const paidAt = paidAtOf(tx);
  const isCurrent = sub.plan === plan.tier;
  const isPending = sub.pendingPlan === plan.tier;
  if (!isCurrent && !isPending) return "ignored";

  return getDb().$transaction(async (t) => {
    try {
      await t.payment.create({
        data: {
          userId: sub.userId,
          reference: tx.reference,
          plan: plan.tier,
          kind: "renewal",
          status: "SUCCEEDED",
          amountMinor: tx.amount,
          currency: tx.currency,
          channel: tx.channel ?? null,
          providerTransactionId: tx.id === undefined ? null : String(tx.id),
          paidAt,
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        return "ignored" as const; // this charge was already counted
      }
      throw error;
    }
    const previousEnd = sub.currentPeriodEnd;
    const start = previousEnd && previousEnd > paidAt && isCurrent ? previousEnd : paidAt;
    await t.subscription.update({
      where: { id: sub.id },
      data: {
        plan: plan.tier,
        status: "ACTIVE",
        currentPeriodStart: start,
        currentPeriodEnd: addMonths(start, 1),
        lastPaymentFailedAt: null,
        ...(isCurrent
          ? {}
          : {
              // The booked cheaper plan has started: it becomes the subscription.
              providerSubscriptionId: sub.pendingSubscriptionId,
              providerEmailToken: sub.pendingEmailToken,
              pendingPlan: null,
              pendingSubscriptionId: null,
              pendingEmailToken: null,
              cancelAtPeriodEnd: false,
            }),
      },
    });
    return "applied" as const;
  });
}

async function onSubscriptionCreate(data: unknown): Promise<Outcome> {
  const created = subscriptionSchema.parse(data);
  const plan = await planByCode(created.plan);
  const sub = await findSubscription({
    code: created.subscription_code,
    customerCode: created.customer?.customer_code,
    email: created.customer?.email,
  });
  if (!plan || !sub) return "ignored";
  const code = created.subscription_code;
  const token = created.email_token ?? null;
  if (sub.providerSubscriptionId === code || sub.pendingSubscriptionId === code) {
    if (token && sub.providerSubscriptionId === code && sub.providerEmailToken !== token) {
      await getDb().subscription.update({
        where: { id: sub.id },
        data: { providerEmailToken: token },
      });
      return "applied";
    }
    return "ignored";
  }
  if (sub.plan === plan.tier) {
    // The payment is already counted: this is the subscription that will renew it.
    const replaced = sub.providerSubscriptionId;
    await getDb().subscription.update({
      where: { id: sub.id },
      data: {
        providerSubscriptionId: code,
        providerEmailToken: token,
        providerCustomerId: created.customer?.customer_code ?? sub.providerCustomerId,
        authorizationCode:
          created.authorization?.reusable === true
            ? (created.authorization.authorization_code ?? sub.authorizationCode)
            : sub.authorizationCode,
        supersededSubscriptionId: replaced ?? sub.supersededSubscriptionId,
        supersededEmailToken: replaced ? sub.providerEmailToken : sub.supersededEmailToken,
      },
    });
    return "applied";
  }
  // Announced before its payment was confirmed: hold it until the payment is applied.
  await getDb().subscription.update({
    where: { id: sub.id },
    data: { pendingPlan: plan.tier, pendingSubscriptionId: code, pendingEmailToken: token },
  });
  return "applied";
}

async function onPaymentFailed(data: unknown): Promise<Outcome> {
  const body = z
    .looseObject({
      invoice_code: z.string().optional(),
      description: z.string().nullish(),
      amount: z.number().optional(),
      subscription: subscriptionSchema.optional(),
      customer: z
        .looseObject({ customer_code: z.string().optional(), email: z.string().optional() })
        .optional(),
    })
    .parse(data);
  const code = body.subscription?.subscription_code;
  const sub = await findSubscription({
    code,
    customerCode: body.customer?.customer_code,
    email: body.customer?.email,
  });
  if (!sub) return "ignored";
  const current =
    code !== undefined &&
    (code === sub.providerSubscriptionId || code === sub.pendingSubscriptionId);
  if (!current && code !== undefined) return "ignored"; // a subscription we already replaced
  const plans = await listPlans();
  const tier =
    code && code === sub.pendingSubscriptionId && sub.pendingPlan ? sub.pendingPlan : sub.plan;
  const plan = plans.find((p) => p.tier === tier);
  const reference = `failed:${body.invoice_code ?? `${code ?? sub.id}:${sub.currentPeriodEnd?.toISOString() ?? "now"}`}`;
  return getDb().$transaction(async (t) => {
    try {
      await t.payment.create({
        data: {
          userId: sub.userId,
          reference,
          plan: tier,
          kind: "renewal",
          status: "FAILED",
          amountMinor: body.amount ?? plan?.priceMinor ?? 0,
          currency: plan?.currency ?? "NGN",
          failureReason: body.description || "The renewal payment was declined.",
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        return "ignored" as const;
      }
      throw error;
    }
    await t.subscription.update({
      where: { id: sub.id },
      data: { status: "PAST_DUE", lastPaymentFailedAt: new Date() },
    });
    return "applied" as const;
  });
}

async function onSubscriptionEnded(data: unknown, kind: "not_renew" | "disable"): Promise<Outcome> {
  const ended = subscriptionSchema.parse(data);
  const code = ended.subscription_code;
  const sub = await findSubscription({ code });
  if (!sub) return "ignored";
  if (sub.providerSubscriptionId === code) {
    await getDb().subscription.update({
      where: { id: sub.id },
      data:
        kind === "disable"
          ? { status: "CANCELED", cancelAtPeriodEnd: true }
          : { cancelAtPeriodEnd: true },
    });
    return "applied";
  }
  if (kind === "disable" && sub.supersededSubscriptionId === code) {
    await clearSuperseded(sub.id, code);
    return "applied";
  }
  return "ignored";
}

async function applyEvent(type: string, data: unknown): Promise<Outcome> {
  switch (type) {
    case "charge.success":
      return onChargeSuccess(data);
    case "subscription.create":
      return onSubscriptionCreate(data);
    case "invoice.payment_failed":
      return onPaymentFailed(data);
    case "subscription.not_renew":
      return onSubscriptionEnded(data, "not_renew");
    case "subscription.disable":
      return onSubscriptionEnded(data, "disable");
    default:
      // invoice.create, invoice.update, subscription.expiring_cards, disputes: nothing to do yet.
      return "ignored";
  }
}

export interface WebhookResult {
  status: 200 | 400 | 401 | 500;
  body: string;
}

/**
 * Handles one delivery from Paystack. The signature is checked on the raw text first. A
 * delivery seen before (the provider repeats them byte for byte) is acknowledged without being
 * applied again; one that failed last time is tried again.
 */
export async function handleWebhook(
  rawBody: string,
  headers: WebhookHeaders,
): Promise<WebhookResult> {
  const env = getEnv();
  const valid = verifyWebhook(rawBody, headers, {
    webhookSecret: env.PAYSTACK_WEBHOOK_SECRET,
    secretKey: env.PAYSTACK_SECRET_KEY,
  });
  if (!valid) return { status: 401, body: "Invalid signature." };

  let parsed: z.infer<typeof eventSchema>;
  try {
    parsed = eventSchema.parse(JSON.parse(rawBody));
  } catch {
    return { status: 400, body: "Not a webhook event." };
  }
  const eventKey = createHash("sha256").update(rawBody).digest("hex");
  const db = getDb();
  const seen = await db.billingEvent.findUnique({ where: { eventKey } });
  if (seen && (seen.outcome === "applied" || seen.outcome === "ignored")) {
    return { status: 200, body: "Already handled." };
  }
  if (!seen) {
    try {
      await db.billingEvent.create({
        data: {
          provider: "paystack",
          eventKey,
          type: parsed.event,
          payload: JSON.parse(rawBody) as Prisma.InputJsonValue,
        },
      });
    } catch (error) {
      // Two copies arrived together: the other one is doing the work.
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"))
        throw error;
    }
  }
  try {
    const outcome = await applyEvent(parsed.event, parsed.data);
    await db.billingEvent.update({
      where: { eventKey },
      data: { outcome, error: null, processedAt: new Date() },
    });
    return { status: 200, body: outcome };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[billing] Webhook ${parsed.event} failed:`, error);
    await db.billingEvent
      .update({ where: { eventKey }, data: { outcome: "failed", error: message.slice(0, 500) } })
      .catch((e: unknown) => console.error("[billing] Could not record the failure:", e));
    // Not 200: Paystack will deliver it again.
    return { status: 500, body: "Could not be applied." };
  }
}

// --- maintenance --------------------------------------------------------------------------

/** Cancels replaced subscriptions that are still charging, and closes checkouts nobody finished. */
export async function advanceBilling(): Promise<void> {
  if (!billingEnabled()) return;
  if (billingConfigured()) await settleSuperseded();
  await getDb().payment.updateMany({
    where: { status: "PENDING", createdAt: { lt: new Date(Date.now() - 24 * 3_600_000) } },
    data: { status: "FAILED", failureReason: "The checkout was not completed." },
  });
}

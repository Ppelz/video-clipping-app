import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { getEnv } from "../env";
import { AppError } from "../errors";

/**
 * A small client for the parts of Paystack's API that billing needs. Written from Paystack's
 * documentation (https://paystack.com/docs/api/). Every call has a timeout; a failure becomes an
 * AppError whose message is safe to show.
 */

/** A failed provider call. `refused` means the provider answered no (retrying will not help). */
export class ProviderError extends AppError {
  constructor(
    message: string,
    readonly refused: boolean,
  ) {
    super("internal_error", message, 502);
  }
}

export const billingConfigured = () => Boolean(getEnv().PAYSTACK_SECRET_KEY);
export const billingTestMode = () => getEnv().PAYSTACK_SECRET_KEY?.startsWith("sk_test_") ?? true;

const envelope = z.looseObject({
  status: z.boolean(),
  message: z.string().optional(),
  data: z.unknown().optional(),
});

async function call(
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
): Promise<unknown> {
  const env = getEnv();
  if (!env.PAYSTACK_SECRET_KEY) {
    throw new AppError("not_configured", "Payments aren't set up on this server yet.", 503);
  }
  let response: Response;
  try {
    response = await fetch(new URL(path, env.PAYSTACK_BASE_URL), {
      method,
      headers: {
        Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    console.error(`[paystack] ${method} ${path} could not be reached:`, error);
    throw new ProviderError("The payment provider could not be reached. Try again.", false);
  }
  const parsed = envelope.safeParse(await response.json().catch(() => null));
  if (!response.ok || !parsed.success || !parsed.data.status) {
    const reason = parsed.success ? parsed.data.message : `HTTP ${response.status}`;
    console.error(`[paystack] ${method} ${path} failed (${response.status}): ${reason}`);
    throw new ProviderError(
      response.status >= 500
        ? "The payment provider is having trouble. Try again soon."
        : `The payment provider refused the request: ${reason ?? "unknown reason"}`,
      response.status < 500,
    );
  }
  return parsed.data.data;
}

const customer = z.looseObject({
  customer_code: z.string().optional(),
  email: z.string().optional(),
});
const authorization = z.looseObject({
  authorization_code: z.string().optional(),
  reusable: z.boolean().optional(),
  channel: z.string().optional(),
});
/** Plans appear as a code, an object, or null depending on the call. */
const planRef = z
  .union([z.string(), z.looseObject({ plan_code: z.string().optional() }), z.null()])
  .optional()
  .transform((value) => (typeof value === "string" ? value : (value?.plan_code ?? null)));

export const transactionSchema = z.looseObject({
  id: z.union([z.number(), z.string()]).optional(),
  status: z.string(),
  reference: z.string(),
  amount: z.number(),
  currency: z.string(),
  channel: z.string().nullish(),
  paid_at: z.string().nullish(),
  gateway_response: z.string().nullish(),
  customer: customer.optional(),
  authorization: authorization.optional(),
  plan: planRef,
});
export type PaystackTransaction = z.infer<typeof transactionSchema>;

export const subscriptionSchema = z.looseObject({
  subscription_code: z.string(),
  email_token: z.string().optional(),
  status: z.string().optional(),
  next_payment_date: z.string().nullish(),
  plan: planRef,
  customer: customer.optional(),
  authorization: authorization.optional(),
});
export type PaystackSubscription = z.infer<typeof subscriptionSchema>;

const initialized = z.looseObject({ authorization_url: z.url(), reference: z.string() });
const planCreated = z.looseObject({ plan_code: z.string() });
const link = z.string().url();

export const paystack = {
  async initializeTransaction(input: {
    email: string;
    amountMinor: number;
    currency: string;
    reference: string;
    plan: string;
    callbackUrl: string;
    metadata: Record<string, unknown>;
  }) {
    const data = await call("POST", "/transaction/initialize", {
      email: input.email,
      amount: input.amountMinor,
      currency: input.currency,
      reference: input.reference,
      plan: input.plan,
      callback_url: input.callbackUrl,
      metadata: input.metadata,
    });
    return initialized.parse(data);
  },

  async verifyTransaction(reference: string): Promise<PaystackTransaction> {
    return transactionSchema.parse(
      await call("GET", `/transaction/verify/${encodeURIComponent(reference)}`),
    );
  },

  /** Starts a subscription for a customer who has already paid, optionally from a later date. */
  async createSubscription(input: {
    customer: string;
    plan: string;
    authorization: string;
    startDate?: Date;
  }): Promise<PaystackSubscription> {
    return subscriptionSchema.parse(
      await call("POST", "/subscription", {
        customer: input.customer,
        plan: input.plan,
        authorization: input.authorization,
        start_date: input.startDate?.toISOString(),
      }),
    );
  },

  async fetchSubscription(code: string): Promise<PaystackSubscription> {
    return subscriptionSchema.parse(await call("GET", `/subscription/${encodeURIComponent(code)}`));
  },

  async disableSubscription(code: string, token: string): Promise<void> {
    await call("POST", "/subscription/disable", { code, token });
  },

  async enableSubscription(code: string, token: string): Promise<void> {
    await call("POST", "/subscription/enable", { code, token });
  },

  /** A page where the customer can change the card used for the subscription. */
  async manageLink(code: string): Promise<string> {
    const data = await call("GET", `/subscription/${encodeURIComponent(code)}/manage/link/`);
    return link.parse(typeof data === "string" ? data : (data as { link?: unknown } | null)?.link);
  },

  async createPlan(input: {
    name: string;
    amountMinor: number;
    interval: string;
    currency: string;
  }) {
    return planCreated.parse(
      await call("POST", "/plan", {
        name: input.name,
        amount: input.amountMinor,
        interval: input.interval,
        currency: input.currency,
      }),
    ).plan_code;
  },

  async updatePlan(code: string, input: { name: string; amountMinor: number }) {
    await call("PUT", `/plan/${encodeURIComponent(code)}`, {
      name: input.name,
      amount: input.amountMinor,
      update_existing_subscriptions: false,
    });
  },
};

// --- webhooks -------------------------------------------------------------------------------

const hmac = (secret: string, message: string) =>
  createHmac("sha512", secret).update(message).digest("hex");

function sameHex(expected: string, given: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(given, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface WebhookHeaders {
  /** `Paystack-Signature`: a timestamp and signatures made with the webhook signing secret. */
  signature: string | null;
  /** The older `X-Paystack-Signature`: an HMAC of the body made with the secret key. */
  legacySignature: string | null;
}

const TOLERANCE_SECONDS = 300;

/**
 * True when the request really came from Paystack. The body must be the raw text received:
 * re-encoding parsed JSON can change a byte and break the match.
 *
 * With the current scheme the signed text is `<timestamp>.<body>`, made with the webhook signing
 * secret, and deliveries more than five minutes old are refused (a captured request cannot be
 * replayed later). The older scheme signs only the body with the secret key.
 */
export function verifyWebhook(
  rawBody: string,
  headers: WebhookHeaders,
  secrets: { webhookSecret?: string; secretKey?: string },
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (headers.signature) {
    if (!secrets.webhookSecret) return false;
    const parts = headers.signature.split(",").map((part) => {
      const at = part.indexOf("=");
      return [part.slice(0, at).trim(), part.slice(at + 1).trim()] as const;
    });
    const timestamp = parts.find(([k]) => k === "t")?.[1];
    const seconds = Number(timestamp);
    if (!timestamp || !Number.isFinite(seconds)) return false;
    if (Math.abs(nowSeconds - seconds) > TOLERANCE_SECONDS) return false;
    const expected = hmac(secrets.webhookSecret, `${timestamp}.${rawBody}`);
    // A value is "<key id>:<signature>"; two are sent while a secret is being replaced.
    return parts
      .filter(([k]) => k === "v1")
      .some(([, value]) => sameHex(expected, value.slice(value.lastIndexOf(":") + 1)));
  }
  if (headers.legacySignature && secrets.secretKey) {
    return sameHex(hmac(secrets.secretKey, rawBody), headers.legacySignature);
  }
  return false;
}

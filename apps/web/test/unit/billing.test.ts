import { createHmac } from "node:crypto";
import type { UsageLine } from "@clipping/shared";
import { DEFAULT_PLANS } from "@clipping/shared";
import { describe, expect, it } from "vitest";
import {
  describeLimits,
  formatMoney,
  formatUsage,
  usagePercent,
} from "@/components/billing/describe";
import {
  addMonths,
  calendarMonth,
  standing,
  usagePeriod,
  type SubscriptionState,
} from "@/server/billing/period";
import { verifyWebhook } from "@/server/billing/paystack";

const utc = (s: string) => new Date(`${s}T00:00:00Z`);

describe("addMonths", () => {
  it("keeps the day, and clamps to the end of a short month", () => {
    expect(addMonths(utc("2026-01-15"), 1).toISOString()).toBe("2026-02-15T00:00:00.000Z");
    expect(addMonths(utc("2026-01-31"), 1).toISOString()).toBe("2026-02-28T00:00:00.000Z");
    expect(addMonths(utc("2028-01-31"), 1).toISOString()).toBe("2028-02-29T00:00:00.000Z");
    expect(addMonths(utc("2026-12-10"), 1).toISOString()).toBe("2027-01-10T00:00:00.000Z");
  });
});

const sub = (over: Partial<SubscriptionState> = {}): SubscriptionState => ({
  plan: "PRO",
  status: "ACTIVE",
  currentPeriodStart: utc("2026-12-01"),
  currentPeriodEnd: utc("2027-01-01"),
  cancelAtPeriodEnd: false,
  ...over,
});

describe("which plan applies", () => {
  it("is the free plan for free, or a paid plan with no period on record", () => {
    expect(standing(sub({ plan: "FREE" }), utc("2026-12-10"), 3).plan).toBe("FREE");
    expect(standing(sub({ currentPeriodEnd: null }), utc("2026-12-10"), 3).plan).toBe("FREE");
  });

  it("keeps a paid plan during the period, even when cancelled or past due", () => {
    const now = utc("2026-12-20");
    expect(standing(sub(), now, 3).plan).toBe("PRO");
    expect(standing(sub({ cancelAtPeriodEnd: true }), now, 3).plan).toBe("PRO");
    expect(standing(sub({ status: "CANCELED", cancelAtPeriodEnd: true }), now, 3).plan).toBe("PRO");
    expect(standing(sub({ status: "PAST_DUE" }), now, 3).plan).toBe("PRO");
  });

  it("keeps an unrenewed plan for the grace days, then drops to free", () => {
    const inGrace = standing(sub(), utc("2027-01-03"), 3);
    expect(inGrace).toMatchObject({ plan: "PRO", inGrace: true });
    expect(inGrace.graceEndsAt?.toISOString()).toBe("2027-01-04T00:00:00.000Z");
    expect(standing(sub({ status: "PAST_DUE" }), utc("2027-01-03"), 3).plan).toBe("PRO");
    expect(standing(sub(), utc("2027-01-04"), 3).plan).toBe("FREE");
    expect(standing(sub(), utc("2027-01-03"), 0).plan).toBe("FREE");
  });

  it("does not give grace to a cancelled plan that has ended", () => {
    const ended = sub({ cancelAtPeriodEnd: true });
    expect(standing(ended, utc("2027-01-01"), 3).plan).toBe("FREE");
    expect(standing(sub({ status: "CANCELED" }), utc("2027-01-01"), 3).plan).toBe("FREE");
  });
});

describe("the window allowances are counted in", () => {
  it("is the calendar month on the free plan", () => {
    const period = calendarMonth(new Date("2026-12-10T15:00:00Z"));
    expect(period.start.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(period.end.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    expect(period.paid).toBe(false);
  });

  it("is the billing period on a paid plan", () => {
    const now = utc("2026-12-20");
    const period = usagePeriod(sub({ currentPeriodStart: utc("2026-12-05") }), "PRO", now);
    expect(period).toMatchObject({ paid: true });
    expect(period.start.toISOString()).toBe("2026-12-05T00:00:00.000Z");
    expect(period.end.toISOString()).toBe("2027-01-05T00:00:00.000Z");
  });

  it("rolls forward a month at a time when the renewal is late, so allowances still reset", () => {
    const period = usagePeriod(
      sub({ currentPeriodStart: utc("2026-10-05") }),
      "PRO",
      utc("2026-12-20"),
    );
    expect(period.start.toISOString()).toBe("2026-12-05T00:00:00.000Z");
    expect(period.end.toISOString()).toBe("2027-01-05T00:00:00.000Z");
  });

  it("uses the calendar month when the paid plan has lapsed to free", () => {
    expect(usagePeriod(sub(), "FREE", utc("2026-12-20")).paid).toBe(false);
  });

  it("stays in a paid period when a renewal was recorded before the old one ended", () => {
    const now = utc("2026-12-20");
    const period = usagePeriod(sub({ currentPeriodStart: utc("2027-01-05") }), "PRO", now);
    expect(period.paid).toBe(true);
    expect(period.start <= now && now < period.end).toBe(true);
    expect(period.end.toISOString()).toBe("2027-01-05T00:00:00.000Z");
  });
});

describe("webhook signatures", () => {
  const body = JSON.stringify({ event: "charge.success", data: { reference: "r1" } });
  const webhookSecret = "whsec_test_secret";
  const secretKey = "sk_test_key";
  const now = 1_800_000_000;
  const sign = (t: number, text = body, secret = webhookSecret) =>
    createHmac("sha512", secret).update(`${t}.${text}`).digest("hex");
  const headers = (signature: string | null, legacySignature: string | null = null) => ({
    signature,
    legacySignature,
  });
  const check = (h: ReturnType<typeof headers>, text = body) =>
    verifyWebhook(text, h, { webhookSecret, secretKey }, now);

  it("accepts the current scheme: a timestamp and an HMAC of timestamp.body", () => {
    expect(check(headers(`t=${now},v1=key_1:${sign(now)}`))).toBe(true);
  });

  it("accepts either of two signatures while a secret is being replaced", () => {
    const bad = "0".repeat(128);
    expect(check(headers(`t=${now},v1=old:${bad},v1=new:${sign(now)}`))).toBe(true);
    expect(check(headers(`t=${now},v1=old:${bad},v1=new:${bad}`))).toBe(false);
  });

  it("refuses a changed body, another secret, a missing or garbled header", () => {
    const h = headers(`t=${now},v1=k:${sign(now)}`);
    expect(check(h, body.replace("r1", "r2"))).toBe(false);
    expect(check(headers(`t=${now},v1=k:${sign(now, body, "whsec_other")}`))).toBe(false);
    expect(check(headers(null, null))).toBe(false);
    expect(check(headers("garbage"))).toBe(false);
    expect(check(headers(`v1=k:${sign(now)}`))).toBe(false);
    expect(check(headers(`t=abc,v1=k:${sign(now)}`))).toBe(false);
  });

  it("refuses a delivery more than five minutes from now, in either direction", () => {
    expect(check(headers(`t=${now - 301},v1=k:${sign(now - 301)}`))).toBe(false);
    expect(check(headers(`t=${now + 301},v1=k:${sign(now + 301)}`))).toBe(false);
    expect(check(headers(`t=${now - 299},v1=k:${sign(now - 299)}`))).toBe(true);
  });

  it("refuses the current scheme when no signing secret is configured", () => {
    expect(verifyWebhook(body, headers(`t=${now},v1=k:${sign(now)}`), { secretKey }, now)).toBe(
      false,
    );
  });

  it("accepts the older scheme (HMAC of the body with the secret key) only when it is alone", () => {
    const legacy = createHmac("sha512", secretKey).update(body).digest("hex");
    expect(check(headers(null, legacy))).toBe(true);
    expect(check(headers(null, legacy.replace(/.$/, "0")))).toBe(false);
    expect(verifyWebhook(body, headers(null, legacy), {}, now)).toBe(false);
  });

  it("does not let a valid older signature rescue a bad current one", () => {
    const legacy = createHmac("sha512", secretKey).update(body).digest("hex");
    expect(check(headers(`t=${now},v1=k:${"0".repeat(128)}`, legacy))).toBe(false);
  });
});

describe("how plans and usage are shown", () => {
  it("formats money from the smallest unit", () => {
    expect(formatMoney(1_500_000, "NGN")).toBe("₦15,000");
    expect(formatMoney(150_050, "NGN")).toBe("₦1,500.50");
    expect(formatMoney(0, "NGN")).toBe("₦0");
    expect(formatMoney(2500, "xof")).toBe("XOF 25");
  });

  it("lists what a plan includes, in plain words", () => {
    const [free, pro, business] = DEFAULT_PLANS.map((p) => describeLimits(p.limits));
    expect(free).toContain("Caption presets");
    expect(free).toContain("Exports up to 720p");
    expect(pro).toContain("Custom caption fonts, colours and timing");
    expect(pro).toContain("Exports up to 1080p");
    expect(business).toContain("Exports up to 4K");
    expect(business).toContain("Fastest processing queue");
    expect(business).toContain("Hand-placed crops and blurred-background framing");
    expect(free).not.toContain("Hand-placed crops and blurred-background framing");
  });

  it("works out the bar and the words for a usage line", () => {
    const line = (over: Partial<UsageLine>): UsageLine => ({
      meter: "exports",
      used: 2,
      limit: 5,
      inFlight: 1,
      ...over,
    });
    expect(usagePercent(line({}))).toBe(60);
    expect(usagePercent(line({ used: 9 }))).toBe(100);
    expect(usagePercent(line({ limit: null }))).toBe(0);
    expect(usagePercent(line({ limit: 0 }))).toBe(100);
    expect(formatUsage(line({}))).toEqual({ used: "2", limit: "5" });
    expect(formatUsage(line({ limit: null })).limit).toBeNull();
    expect(formatUsage(line({ meter: "storage", used: 1024 ** 3, limit: 2 * 1024 ** 3 }))).toEqual({
      used: "1.0 GB",
      limit: "2.0 GB",
    });
    expect(formatUsage(line({ meter: "uploadMinutes", used: 12, limit: 30 }))).toEqual({
      used: "12 min",
      limit: "30 min",
    });
  });
});

import type { PlanTier } from "@clipping/shared";

/** What the rules need to know about a subscription. */
export interface SubscriptionState {
  plan: PlanTier;
  status: "ACTIVE" | "PAST_DUE" | "CANCELED";
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
}

/** Adds calendar months in UTC, keeping the day of the month where it exists (31 Jan + 1 = 28 Feb). */
export function addMonths(date: Date, months: number): Date {
  const result = new Date(date.getTime());
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const last = new Date(
    Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0),
  ).getUTCDate();
  result.setUTCDate(Math.min(day, last));
  return result;
}

const DAY_MS = 86_400_000;

export interface Standing {
  /** The plan whose limits apply now. */
  plan: PlanTier;
  /** True when a paid plan is being honoured past its period while a renewal is awaited. */
  inGrace: boolean;
  /** When a paid plan stops being honoured, if it is not renewed. */
  graceEndsAt: Date | null;
}

/**
 * Which plan applies right now.
 * - A paid period that has not ended always counts, even if cancelled: it was paid for.
 * - After the end, an uncancelled subscription keeps working for the grace period, so a renewal
 *   payment that is late (or a webhook that is) does not cut a customer off.
 * - Anything else is the free plan.
 */
export function standing(sub: SubscriptionState, now: Date, graceDays: number): Standing {
  if (sub.plan === "FREE" || !sub.currentPeriodEnd) {
    return { plan: "FREE", inGrace: false, graceEndsAt: null };
  }
  const end = sub.currentPeriodEnd;
  if (now < end) return { plan: sub.plan, inGrace: false, graceEndsAt: null };
  const graceEndsAt = new Date(end.getTime() + graceDays * DAY_MS);
  const renewing = sub.status !== "CANCELED" && !sub.cancelAtPeriodEnd;
  if (renewing && now < graceEndsAt) return { plan: sub.plan, inGrace: true, graceEndsAt };
  return { plan: "FREE", inGrace: false, graceEndsAt };
}

export interface UsagePeriod {
  start: Date;
  end: Date;
  /** True when the dates come from a paid subscription rather than the calendar month. */
  paid: boolean;
}

/** The calendar month in UTC, used on the free plan. */
export function calendarMonth(now: Date): UsagePeriod {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { start, end: addMonths(start, 1), paid: false };
}

/**
 * The window allowances are counted in. A paid plan counts from the start of its billing period;
 * if the renewal is late, the window rolls on a month at a time so allowances still reset.
 */
export function usagePeriod(sub: SubscriptionState, active: PlanTier, now: Date): UsagePeriod {
  if (active === "FREE" || !sub.currentPeriodStart) return calendarMonth(now);
  const anchor = sub.currentPeriodStart;
  let months = 0;
  let start = anchor;
  while (addMonths(anchor, months + 1) <= now && months < 600) {
    months += 1;
    start = addMonths(anchor, months);
  }
  if (now < anchor) {
    // A renewal recorded before the old period ended starts in the future. The period being
    // lived in now is the one before it, still paid for, not a free calendar month.
    let back = 0;
    while (start > now && back < 600) {
      back += 1;
      start = addMonths(anchor, -back);
    }
    return { start, end: addMonths(start, 1), paid: true };
  }
  return { start, end: addMonths(anchor, months + 1), paid: true };
}

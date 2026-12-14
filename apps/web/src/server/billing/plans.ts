import "server-only";
import {
  PLAN_TIERS,
  planLimitsSchema,
  type PlanLimits,
  type PlanTier,
  type PlanView,
} from "@clipping/shared";
import { getDb } from "../db";

export interface PlanRecord {
  tier: PlanTier;
  name: string;
  description: string;
  priceMinor: number;
  currency: string;
  interval: string;
  paystackPlanCode: string | null;
  limits: PlanLimits;
  sortOrder: number;
}

function toRecord(row: {
  tier: PlanTier;
  name: string;
  description: string;
  priceMinor: number;
  currency: string;
  interval: string;
  paystackPlanCode: string | null;
  limits: unknown;
  sortOrder: number;
}): PlanRecord {
  // Limits are edited by hand in the database: refuse a typo loudly instead of guessing.
  const limits = planLimitsSchema.safeParse(row.limits);
  if (!limits.success) {
    const issue = limits.error.issues[0];
    throw new Error(
      `The limits of the ${row.tier} plan are invalid (${issue?.path.join(".")}: ${issue?.message}). Fix the plans table.`,
    );
  }
  return { ...row, limits: limits.data };
}

export async function getPlan(tier: PlanTier): Promise<PlanRecord> {
  const row = await getDb().plan.findUnique({ where: { tier } });
  if (!row) throw new Error(`The ${tier} plan is missing from the plans table.`);
  return toRecord(row);
}

/** Every plan that can be chosen, cheapest first. */
export async function listPlans(): Promise<PlanRecord[]> {
  const rows = await getDb().plan.findMany({
    where: { active: true, tier: { in: [...PLAN_TIERS] } },
    orderBy: { sortOrder: "asc" },
  });
  return rows.map(toRecord);
}

export function toPlanView(plan: PlanRecord, providerConfigured: boolean): PlanView {
  return {
    tier: plan.tier,
    name: plan.name,
    description: plan.description,
    priceMinor: plan.priceMinor,
    currency: plan.currency,
    interval: plan.interval,
    limits: plan.limits,
    purchasable: plan.tier === "FREE" || (providerConfigured && plan.paystackPlanCode !== null),
  };
}

/** The plans for the public pricing section. Null when they cannot be read, so the page can say so. */
export async function loadPublicPlans(): Promise<PlanRecord[] | null> {
  try {
    return await listPlans();
  } catch (error) {
    console.error("[billing] Could not load the plans:", error);
    return null;
  }
}

import { z } from "zod";
import { MAX_EXPORT_CLIPS } from "./export";
import { captionPreset, type CaptionSettings, type RenderFormat } from "./format";

/** The plans, cheapest first. The tier names are stored in the database. */
export const PLAN_TIERS = ["FREE", "PRO", "BUSINESS"] as const;
export type PlanTier = (typeof PLAN_TIERS)[number];
export const PAID_PLAN_TIERS = ["PRO", "BUSINESS"] as const;
export type PaidPlanTier = (typeof PAID_PLAN_TIERS)[number];

export const planRank = (tier: PlanTier): number => PLAN_TIERS.indexOf(tier);

/** Output sizes a plan can allow, by short side in pixels. */
export const PLAN_RESOLUTIONS = ["720p", "1080p", "2160p"] as const;
export type PlanResolution = (typeof PLAN_RESOLUTIONS)[number];

/** "1080p" is 1080. Anything else (such as "source") has no height of its own. */
export function resolutionHeight(resolution: string): number | null {
  const match = /^(\d{3,4})p$/.exec(resolution);
  return match ? Number(match[1]) : null;
}

const allowance = z.int().min(0).max(Number.MAX_SAFE_INTEGER).nullable();

/**
 * What a plan allows. A number is a limit; null means no limit. "Monthly" allowances count from
 * the start of the current billing period (the calendar month on the free plan). The limits of
 * each plan are rows in the `plans` table, so changing them needs no deploy.
 */
export const planLimitsSchema = z.strictObject({
  /** Projects that exist at once (not counting deleted ones). */
  maxProjects: allowance,
  /** The longest single video, in minutes. */
  maxVideoMinutes: allowance,
  monthlyUploadMinutes: allowance,
  /** Minutes of video put through transcription and analysis. */
  monthlyProcessedMinutes: allowance,
  monthlyAnalyses: allowance,
  /** Clips the AI suggests. */
  monthlyAiClips: allowance,
  monthlyRenders: allowance,
  monthlyExports: allowance,
  /** Everything stored: originals, rendered clips and exports. */
  storageBytes: allowance,
  maxClipsPerExport: z.int().min(1).max(MAX_EXPORT_CLIPS),
  maxExportResolution: z.enum(PLAN_RESOLUTIONS),
  /** Changing caption fonts, colours and positions, not just picking a preset. */
  captionCustomization: z.boolean(),
  /** Following the main person when cropping to a new shape. */
  advancedEditing: z.boolean(),
  /** Queue priority: a lower number is processed first. */
  priority: z.int().min(1).max(100),
});
export type PlanLimits = z.infer<typeof planLimitsSchema>;

const GB = 1024 ** 3;

export interface PlanDefinition {
  tier: PlanTier;
  name: string;
  description: string;
  /** In the smallest currency unit (kobo for NGN). */
  priceMinor: number;
  currency: string;
  sortOrder: number;
  limits: PlanLimits;
}

/**
 * The starting values, copied into the `plans` table by the migration. Edit the table (see
 * docs/billing.md) to change a plan; these are the values used by tests and a fresh install.
 * Prices are placeholders: set your own before charging anyone.
 */
export const DEFAULT_PLANS: readonly PlanDefinition[] = [
  {
    tier: "FREE",
    name: "Free",
    description: "Try the whole flow on a few short videos.",
    priceMinor: 0,
    currency: "NGN",
    sortOrder: 0,
    limits: {
      maxProjects: 3,
      maxVideoMinutes: 20,
      monthlyUploadMinutes: 30,
      monthlyProcessedMinutes: 30,
      monthlyAnalyses: 5,
      monthlyAiClips: 20,
      monthlyRenders: 20,
      monthlyExports: 5,
      storageBytes: 2 * GB,
      maxClipsPerExport: 3,
      maxExportResolution: "720p",
      captionCustomization: false,
      advancedEditing: false,
      priority: 10,
    },
  },
  {
    tier: "PRO",
    name: "Pro",
    description: "For creators who publish every week.",
    priceMinor: 1_500_000,
    currency: "NGN",
    sortOrder: 1,
    limits: {
      maxProjects: 30,
      maxVideoMinutes: 120,
      monthlyUploadMinutes: 600,
      monthlyProcessedMinutes: 600,
      monthlyAnalyses: 100,
      monthlyAiClips: 600,
      monthlyRenders: 600,
      monthlyExports: 200,
      storageBytes: 50 * GB,
      maxClipsPerExport: 20,
      maxExportResolution: "1080p",
      captionCustomization: true,
      advancedEditing: false,
      priority: 5,
    },
  },
  {
    tier: "BUSINESS",
    name: "Business",
    description: "For teams and channels with a large back catalogue.",
    priceMinor: 4_500_000,
    currency: "NGN",
    sortOrder: 2,
    limits: {
      maxProjects: 200,
      maxVideoMinutes: 240,
      monthlyUploadMinutes: 3000,
      monthlyProcessedMinutes: 3000,
      monthlyAnalyses: 600,
      monthlyAiClips: 3000,
      monthlyRenders: 3000,
      monthlyExports: 1500,
      storageBytes: 500 * GB,
      maxClipsPerExport: MAX_EXPORT_CLIPS,
      maxExportResolution: "2160p",
      captionCustomization: true,
      advancedEditing: true,
      priority: 1,
    },
  },
];

/** What is measured, in the order the dashboard shows it. */
export const USAGE_METERS = [
  "projects",
  "uploadMinutes",
  "processedMinutes",
  "analyses",
  "aiClips",
  "renders",
  "exports",
  "storage",
] as const;
export type UsageMeter = (typeof USAGE_METERS)[number];

export const USAGE_METER_LABELS: Record<UsageMeter, { label: string; unit: string }> = {
  projects: { label: "Projects", unit: "" },
  uploadMinutes: { label: "Video uploaded", unit: "min" },
  processedMinutes: { label: "Video analysed", unit: "min" },
  analyses: { label: "AI analyses", unit: "" },
  aiClips: { label: "AI clip suggestions", unit: "" },
  renders: { label: "Clips rendered", unit: "" },
  exports: { label: "Exports", unit: "" },
  storage: { label: "Storage", unit: "bytes" },
};

/** The limit a meter is held to, by name. */
export const METER_LIMIT: Record<UsageMeter, keyof PlanLimits> = {
  projects: "maxProjects",
  uploadMinutes: "monthlyUploadMinutes",
  processedMinutes: "monthlyProcessedMinutes",
  analyses: "monthlyAnalyses",
  aiClips: "monthlyAiClips",
  renders: "monthlyRenders",
  exports: "monthlyExports",
  storage: "storageBytes",
};

export const checkoutRequestSchema = z.strictObject({ plan: z.enum(PAID_PLAN_TIERS) });
export const changePlanRequestSchema = z.strictObject({ plan: z.enum(PLAN_TIERS) });
export const verifyCheckoutSchema = z.strictObject({
  reference: z
    .string()
    .min(8)
    .max(100)
    .regex(/^[A-Za-z0-9_.=-]+$/),
});

export interface UsageLine {
  meter: UsageMeter;
  used: number;
  limit: number | null;
  /** Counted but not yet finished (a running analysis or export). */
  inFlight: number;
}

export interface PlanView {
  tier: PlanTier;
  name: string;
  description: string;
  priceMinor: number;
  currency: string;
  interval: string;
  limits: PlanLimits;
  /** False until the plan has been created at the payment provider. */
  purchasable: boolean;
}

export interface PaymentView {
  id: string;
  reference: string;
  plan: PlanTier;
  status: "PENDING" | "SUCCEEDED" | "FAILED";
  amountMinor: number;
  currency: string;
  channel: string | null;
  failureReason: string | null;
  paidAt: string | null;
  createdAt: string;
}

export interface BillingSummary {
  /** What the person actually gets now (a lapsed paid plan falls back to free). */
  plan: PlanTier;
  /** What they are subscribed to, when that differs. */
  subscribedPlan: PlanTier;
  status: "ACTIVE" | "PAST_DUE" | "CANCELED";
  periodStart: string;
  periodEnd: string;
  /** True while the period shown comes from a paid subscription. */
  paidPeriod: boolean;
  cancelAtPeriodEnd: boolean;
  /** True when the provider will charge again by itself. Otherwise the plan ends at periodEnd. */
  renews: boolean;
  pendingPlan: PlanTier | null;
  /** When access was or will be reduced after a failed payment. */
  graceEndsAt: string | null;
  usage: UsageLine[];
  plans: PlanView[];
  payments: PaymentView[];
  provider: { configured: boolean; name: "paystack"; testMode: boolean };
}

/**
 * True when captions differ from a preset (other than moving it to the top, middle or bottom).
 * Picking a preset is open to everyone; changing its fonts, colours and timing is a plan feature.
 */
export function usesCaptionCustomization(captions: CaptionSettings | null): boolean {
  if (!captions) return false;
  const plain = captionPreset(captions.preset, captions.position);
  return (Object.keys(plain) as (keyof CaptionSettings)[]).some(
    (key) => JSON.stringify(plain[key]) !== JSON.stringify(captions[key]),
  );
}

/** Hand-placed crops and blurred-background framing. Smart and centred framing are open to all. */
export function usesAdvancedFraming(format: Pick<RenderFormat, "reframe">): boolean {
  return format.reframe === "manual" || format.reframe === "blur";
}

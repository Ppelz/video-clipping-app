import "server-only";
import {
  MAX_EXPORT_CLIPS,
  METER_LIMIT,
  resolutionHeight,
  usesAdvancedFraming,
  usesCaptionCustomization,
  type PlanLimits,
  type PlanTier,
  type RenderFormat,
  type UsageMeter,
} from "@clipping/shared";
import { getDb } from "../db";
import { getEnv } from "../env";
import { AppError } from "../errors";
import { billingEnabled } from "./enabled";
import { getPlan, type PlanRecord } from "./plans";
import { standing, usagePeriod, type Standing, type UsagePeriod } from "./period";
import { measureUsage, type Measures } from "./usage";

export interface Entitlements {
  plan: PlanRecord;
  limits: PlanLimits;
  period: UsagePeriod;
  standing: Standing;
}

export const planLimitError = (message: string) => new AppError("plan_limit", message, 402);

/** The plan everyone has when BILLING_ENABLED=false: every allowance removed. */
export const PERSONAL_PLAN: PlanRecord = {
  tier: "BUSINESS",
  name: "Personal",
  description: "No limits. This installation has billing turned off.",
  priceMinor: 0,
  currency: "USD",
  interval: "monthly",
  paystackPlanCode: null,
  sortOrder: 0,
  limits: {
    maxProjects: null,
    maxVideoMinutes: null,
    monthlyUploadMinutes: null,
    monthlyProcessedMinutes: null,
    monthlyAnalyses: null,
    monthlyAiClips: null,
    monthlyRenders: null,
    monthlyExports: null,
    storageBytes: null,
    maxClipsPerExport: MAX_EXPORT_CLIPS,
    maxExportResolution: "2160p",
    captionCustomization: true,
    advancedEditing: true,
    priority: 1,
  },
};

export async function getEntitlements(userId: string, now = new Date()): Promise<Entitlements> {
  const sub = await getDb().subscription.findUnique({ where: { userId } });
  const state = {
    plan: sub?.plan ?? ("FREE" as PlanTier),
    status: sub?.status ?? ("ACTIVE" as const),
    currentPeriodStart: sub?.currentPeriodStart ?? null,
    currentPeriodEnd: sub?.currentPeriodEnd ?? null,
    cancelAtPeriodEnd: sub?.cancelAtPeriodEnd ?? false,
  };
  const now_ = standing(state, now, getEnv().BILLING_GRACE_DAYS);
  const plan = billingEnabled() ? await getPlan(now_.plan) : PERSONAL_PLAN;
  return {
    plan,
    limits: plan.limits,
    period: usagePeriod(state, now_.plan, now),
    standing: now_,
  };
}

/** The queue priority for this person's jobs: a lower number runs first. */
export async function jobPriority(userId: string): Promise<number> {
  return (await getEntitlements(userId)).limits.priority;
}

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const size = (bytes: number) =>
  bytes >= GB ? `${(bytes / GB).toFixed(1)} GB` : `${Math.round(bytes / MB)} MB`;
const date = (d: Date) =>
  d.toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "Upgrade ..." is only useful below the top plan. */
const upgrade = (e: Entitlements) =>
  e.plan.tier === "BUSINESS" ? "" : " Upgrade your plan for more.";

function resetNote(e: Entitlements) {
  return `It resets on ${date(e.period.end)}.`;
}

/** What is left of an allowance (null: no limit). Never negative. */
export function remaining(e: Entitlements, measures: Measures, meter: UsageMeter): number | null {
  const limit = e.limits[METER_LIMIT[meter]];
  if (typeof limit !== "number") return null;
  return Math.max(0, limit - measures[meter].used - measures[meter].inFlight);
}

function requireAllowance(
  e: Entitlements,
  measures: Measures,
  meter: UsageMeter,
  adding: number,
  what: string,
) {
  const limit = e.limits[METER_LIMIT[meter]];
  if (typeof limit !== "number") return;
  const total = measures[meter].used + measures[meter].inFlight + adding;
  if (total <= limit + 1e-9) return;
  const monthly = meter !== "projects" && meter !== "storage";
  throw planLimitError(
    meter === "storage"
      ? `Your ${e.plan.name} plan includes ${size(limit)} of storage and you are using ${size(measures[meter].used)}. Delete projects, clips or exports to free space.${upgrade(e)}`
      : meter === "projects"
        ? `Your ${e.plan.name} plan includes ${plural(limit, "project")} and you have ${measures[meter].used}. Delete a project to make room.${upgrade(e)}`
        : `Your ${e.plan.name} plan includes ${limit} ${what} each ${monthly ? "month" : "period"} and ${
            measures[meter].used + measures[meter].inFlight >= limit
              ? "you have used them all"
              : "this would go over"
          }. ${resetNote(e)}${upgrade(e)}`,
  );
}

function requireResolution(e: Entitlements, resolution: string, sourceShortEdge: number | null) {
  const cap = resolutionHeight(e.limits.maxExportResolution) ?? 0;
  // "source" keeps the original size, so it is as big as the video is.
  const wanted = resolutionHeight(resolution) ?? sourceShortEdge ?? 0;
  if (wanted <= cap) return;
  throw planLimitError(
    `${resolution === "source" ? "Original-size output" : resolution} needs a higher plan. Your ${e.plan.name} plan goes up to ${e.limits.maxExportResolution}.${upgrade(e)}`,
  );
}

/** Caption styling and framing a plan does not include. */
export function assertFormatsAllowed(e: Entitlements, formats: RenderFormat[]) {
  if (!e.limits.captionCustomization && formats.some((f) => usesCaptionCustomization(f.captions))) {
    throw planLimitError(
      `Customised captions (your own fonts, colours and timing) are not part of the ${e.plan.name} plan. Pick one of the caption presets, or upgrade.`,
    );
  }
  if (!e.limits.advancedEditing && formats.some(usesAdvancedFraming)) {
    throw planLimitError(
      `Placing the crop by hand and the blurred-background look are not part of the ${e.plan.name} plan. Use smart or centred framing, or upgrade.`,
    );
  }
}

/**
 * Saving clips in the editor. Only styling that is being set or changed is checked, so a person
 * whose plan dropped can still trim and reorder clips that already carry richer styling.
 */
export function assertSaveAllowed(
  e: Entitlements,
  clips: { id?: string | undefined; captionSettings?: unknown; framing?: unknown }[],
  existing: Map<string, { captionSettings: unknown; framing: unknown }>,
) {
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  for (const clip of clips) {
    const before = clip.id ? existing.get(clip.id) : undefined;
    const captions = clip.captionSettings as RenderFormat["captions"] | undefined;
    if (captions && !same(captions, before?.captionSettings)) {
      assertFormatsAllowed(e, [{ captions } as RenderFormat]);
    }
    const framing = clip.framing as Pick<RenderFormat, "reframe"> | null | undefined;
    if (framing && !same(framing, before?.framing)) {
      assertFormatsAllowed(e, [{ captions: null, reframe: framing.reframe } as RenderFormat]);
    }
  }
}

/** Starting an upload: a project slot, room for the file, and some upload minutes left. */
export async function assertCanStartUpload(userId: string, sizeBytes: number | null) {
  const e = await getEntitlements(userId);
  const m = await measureUsage(userId, e.period);
  requireAllowance(e, m, "projects", 1, "projects");
  requireAllowance(e, m, "storage", sizeBytes ?? 0, "storage");
  // The length is not known until the video has been read, so only a used-up allowance stops it here.
  requireAllowance(e, m, "uploadMinutes", 0.001, "minutes of video uploads");
}

/** A video that has been read: is it short enough, and does it fit in what is left? */
export async function assertVideoFits(userId: string, durationMs: number) {
  const e = await getEntitlements(userId);
  const minutes = durationMs / 60_000;
  const longest = e.limits.maxVideoMinutes;
  if (typeof longest === "number" && minutes > longest) {
    throw planLimitError(
      `This video is ${Math.ceil(minutes)} minutes long. Your ${e.plan.name} plan takes videos up to ${longest} minutes.${upgrade(e)}`,
    );
  }
  const m = await measureUsage(userId, e.period);
  requireAllowance(e, m, "uploadMinutes", minutes, "minutes of video uploads");
}

/** Starts an analysis; returns how many clips may be asked for with what is left. */
export async function assertCanAnalyze(
  userId: string,
  durationMs: number,
  askedClips: number,
): Promise<{ maxClips: number }> {
  const e = await getEntitlements(userId);
  const m = await measureUsage(userId, e.period);
  requireAllowance(e, m, "analyses", 1, "AI analyses");
  requireAllowance(e, m, "processedMinutes", durationMs / 60_000, "minutes of video analysis");
  const left = remaining(e, m, "aiClips");
  if (left !== null && left < 1) {
    throw planLimitError(
      `Your ${e.plan.name} plan includes ${e.limits.monthlyAiClips} AI clip suggestions each month and you have used them all. ${resetNote(e)}${upgrade(e)}`,
    );
  }
  return { maxClips: left === null ? askedClips : Math.min(askedClips, left) };
}

export interface RenderCheck {
  count: number;
  resolution: string;
  sourceShortEdge: number | null;
  preview: boolean;
  formats: RenderFormat[];
}

export async function assertCanRender(userId: string, check: RenderCheck) {
  const e = await getEntitlements(userId);
  assertFormatsAllowed(e, check.formats);
  if (check.preview) return;
  requireResolution(e, check.resolution, check.sourceShortEdge);
  const m = await measureUsage(userId, e.period);
  requireAllowance(e, m, "renders", check.count, "rendered clips");
  requireAllowance(e, m, "storage", 0.001, "storage");
}

export interface ExportCheck {
  /** Files that would be made. */
  files: number;
  /** The most clips in any one file. */
  clipsPerFile: number;
  resolution: string;
  formats: RenderFormat[];
}

export async function assertCanExport(userId: string, check: ExportCheck) {
  const e = await getEntitlements(userId);
  assertFormatsAllowed(e, check.formats);
  requireResolution(e, check.resolution, null);
  if (check.clipsPerFile > e.limits.maxClipsPerExport) {
    throw planLimitError(
      `Your ${e.plan.name} plan puts at most ${plural(e.limits.maxClipsPerExport, "clip")} in one export, and this has ${check.clipsPerFile}.${upgrade(e)}`,
    );
  }
  const m = await measureUsage(userId, e.period);
  requireAllowance(e, m, "exports", check.files, "exports");
  requireAllowance(e, m, "storage", 0.001, "storage");
}

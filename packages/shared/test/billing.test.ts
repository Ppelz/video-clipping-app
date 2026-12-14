import { describe, expect, it } from "vitest";
import {
  captionPreset,
  CAPTION_PRESET_IDS,
  DEFAULT_PLANS,
  METER_LIMIT,
  PLAN_TIERS,
  planLimitsSchema,
  planRank,
  resolutionHeight,
  USAGE_METERS,
  usesAdvancedFraming,
  usesCaptionCustomization,
} from "../src";

function limitsAt(index: number) {
  const plan = DEFAULT_PLANS[index];
  if (!plan) throw new Error(`no default plan at ${index}`);
  return plan.limits;
}

describe("plans", () => {
  it("defines every tier once, cheapest first, with valid limits", () => {
    expect(DEFAULT_PLANS.map((p) => p.tier)).toEqual([...PLAN_TIERS]);
    const prices = DEFAULT_PLANS.map((p) => p.priceMinor);
    expect([...prices].sort((a, b) => a - b)).toEqual(prices);
    expect(prices[0]).toBe(0);
    for (const plan of DEFAULT_PLANS)
      expect(planLimitsSchema.parse(plan.limits)).toEqual(plan.limits);
  });

  it("gives each higher plan at least as much of everything", () => {
    for (let i = 1; i < DEFAULT_PLANS.length; i += 1) {
      const lower = limitsAt(i - 1);
      const higher = limitsAt(i);
      for (const meter of USAGE_METERS) {
        const key = METER_LIMIT[meter];
        expect(higher[key] as number).toBeGreaterThanOrEqual(
          lower[key] as number,
        );
      }
      expect(higher.maxClipsPerExport).toBeGreaterThanOrEqual(
        lower.maxClipsPerExport,
      );
      expect(
        resolutionHeight(higher.maxExportResolution),
      ).toBeGreaterThanOrEqual(
        resolutionHeight(lower.maxExportResolution) ?? 0,
      );
      // A lower number is processed first.
      expect(higher.priority).toBeLessThan(lower.priority);
    }
  });

  it("matches the plan brief: standard quality free, 1080p Pro, 4K Business", () => {
    const [free, pro, business] = [limitsAt(0), limitsAt(1), limitsAt(2)];
    expect(free.maxExportResolution).toBe("720p");
    expect(pro.maxExportResolution).toBe("1080p");
    expect(business.maxExportResolution).toBe("2160p");
    expect([free.captionCustomization, pro.captionCustomization]).toEqual([
      false,
      true,
    ]);
    expect([pro.advancedEditing, business.advancedEditing]).toEqual([
      false,
      true,
    ]);
  });

  it("rejects limits with a typo, a negative number or a missing field", () => {
    const base = limitsAt(0);
    expect(
      planLimitsSchema.safeParse({ ...base, maxProjects: -1 }).success,
    ).toBe(false);
    expect(
      planLimitsSchema.safeParse({ ...base, monthlyExport: 3 }).success,
    ).toBe(false);
    const missing: Record<string, unknown> = { ...base };
    delete missing.priority;
    expect(planLimitsSchema.safeParse(missing).success).toBe(false);
    expect(
      planLimitsSchema.safeParse({ ...base, maxProjects: null }).success,
    ).toBe(true);
  });

  it("ranks tiers and reads resolutions", () => {
    expect(planRank("PRO")).toBeGreaterThan(planRank("FREE"));
    expect(resolutionHeight("1080p")).toBe(1080);
    expect(resolutionHeight("2160p")).toBe(2160);
    expect(resolutionHeight("source")).toBeNull();
  });
});

describe("what counts as a plan feature", () => {
  it("treats a preset, even moved to another position, as not customised", () => {
    for (const id of CAPTION_PRESET_IDS) {
      expect(usesCaptionCustomization(captionPreset(id))).toBe(false);
      expect(usesCaptionCustomization(captionPreset(id, "top"))).toBe(false);
    }
    expect(usesCaptionCustomization(null)).toBe(false);
  });

  it("treats any changed style value as customised", () => {
    const base = captionPreset("modern");
    expect(usesCaptionCustomization({ ...base, color: "#123456" })).toBe(true);
    expect(usesCaptionCustomization({ ...base, font: "Anton" })).toBe(true);
    expect(usesCaptionCustomization({ ...base, timingOffsetMs: 100 })).toBe(
      true,
    );
    expect(usesCaptionCustomization({ ...base, keywords: ["growth"] })).toBe(
      true,
    );
  });

  it("limits hand-placed and blurred framing, not smart or centred", () => {
    expect(usesAdvancedFraming({ reframe: "smart" })).toBe(false);
    expect(usesAdvancedFraming({ reframe: "center" })).toBe(false);
    expect(usesAdvancedFraming({ reframe: "manual" })).toBe(true);
    expect(usesAdvancedFraming({ reframe: "blur" })).toBe(true);
  });
});

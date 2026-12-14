import { describe, expect, it } from "vitest";
import { fitToPreset } from "@/server/clips/presets";

// A talk with a sentence ending every 4 seconds.
const sentences = Array.from({ length: 30 }, (_, i) => ({
  startMs: i * 4000,
  endMs: i * 4000 + 3600,
}));

describe("fitToPreset", () => {
  it("leaves the length alone when no preset is chosen", () => {
    expect(fitToPreset({ startMs: 0, endMs: 50_000 }, undefined, sentences)).toEqual({
      startMs: 0,
      endMs: 50_000,
      reason: "natural",
      note: null,
    });
  });

  it("never stretches or pads a clip that is already short enough", () => {
    const fit = fitToPreset({ startMs: 8000, endMs: 20_000 }, 60, sentences);
    expect(fit).toMatchObject({ startMs: 8000, endMs: 20_000, reason: "within" });
  });

  it("shortens a long clip so it ends with a complete sentence", () => {
    const fit = fitToPreset({ startMs: 0, endMs: 52_000 }, 30, sentences);
    expect(fit.reason).toBe("shortened");
    expect(fit.startMs).toBe(0);
    // The last sentence ending by 30 s ends at 27.6 s; a short tail follows.
    expect(fit.endMs).toBe(27_600 + 300);
    expect(fit.endMs).toBeLessThanOrEqual(30_000);
    expect(fit.note).toMatch(/complete sentence/);
  });

  it("keeps the natural length when shortening would cut a sentence", () => {
    // One long sentence from 0 to 50 s: nothing ends near 30 s.
    const fit = fitToPreset({ startMs: 0, endMs: 50_000 }, 30, [{ startMs: 0, endMs: 50_000 }]);
    expect(fit).toMatchObject({ startMs: 0, endMs: 50_000, reason: "kept_natural" });
    expect(fit.note).toMatch(/mid-sentence/);
  });

  it("does not cut back to a stub that loses the point of the clip", () => {
    // The only sentence end inside the ceiling is at 6 s, under 60% of 45 s.
    const fit = fitToPreset({ startMs: 0, endMs: 80_000 }, 45, [
      { startMs: 0, endMs: 6000 },
      { startMs: 6000, endMs: 80_000 },
    ]);
    expect(fit.reason).toBe("kept_natural");
    expect(fit.endMs).toBe(80_000);
  });

  it("says so when there is no transcript to find an ending in", () => {
    const fit = fitToPreset({ startMs: 0, endMs: 70_000 }, 30, []);
    expect(fit.reason).toBe("kept_natural");
    expect(fit.note).toMatch(/no transcript/);
  });

  it("works from a clip that starts mid-video", () => {
    const fit = fitToPreset({ startMs: 41_000, endMs: 100_000 }, 15, sentences);
    expect(fit.reason).toBe("shortened");
    expect(fit.endMs - fit.startMs).toBeLessThanOrEqual(15_000);
    expect(fit.endMs - fit.startMs).toBeGreaterThanOrEqual(9000);
  });
});

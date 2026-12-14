import { CAPTION_PRESETS, captionSettingsSchema, selectionFormat } from "@clipping/shared";
import { describe, expect, it } from "vitest";
import {
  changeCaptions,
  changeFraming,
  effectiveCaptions,
  effectiveFraming,
  parseKeywords,
  presetPatch,
} from "@/lib/clip-format";

const plain = { captionStyle: "podcast", captionPosition: "top" };

describe("editor format settings", () => {
  it("shows the preset and position of a clip that was never customised", () => {
    expect(effectiveCaptions(plain)).toMatchObject({ preset: "podcast", position: "top" });
    expect(effectiveFraming(plain)).toEqual({ reframe: "smart", focusX: 0.5, focusY: 0.5 });
  });

  it("falls back to the default look for an unknown style or broken settings", () => {
    const broken = { captionStyle: "neon", captionPosition: "bottom", captionSettings: { x: 1 } };
    expect(effectiveCaptions(broken).preset).toBe("modern");
  });

  it("writes complete settings on the first change and keeps the old columns in step", () => {
    const patch = changeCaptions(plain, { sizePct: 7, position: "middle" });
    expect(captionSettingsSchema.safeParse(patch.captionSettings).success).toBe(true);
    expect(patch).toMatchObject({ captionStyle: "podcast", captionPosition: "middle" });
    expect(patch.captionSettings.sizePct).toBe(7);
    expect(patch.captionSettings.mode).toBe(CAPTION_PRESETS.podcast.mode);
  });

  it("applies a preset in full", () => {
    const patch = presetPatch("karaoke");
    expect(patch.captionSettings).toEqual(CAPTION_PRESETS.karaoke);
    expect(patch.captionStyle).toBe("karaoke");
  });

  it("is what the renderer will use", () => {
    const patch = changeCaptions(plain, { color: "#00FF00", timingOffsetMs: 300 });
    const format = selectionFormat({
      aspectRatio: "9:16",
      captionsEnabled: true,
      ...plain,
      ...patch,
    });
    expect(format.captions).toMatchObject({ color: "#00FF00", timingOffsetMs: 300 });
  });

  it("keeps the manual focus point inside the picture", () => {
    expect(changeFraming(plain, { reframe: "manual", focusX: 1.4, focusY: -2 }).framing).toEqual({
      reframe: "manual",
      focusX: 1,
      focusY: 0,
    });
  });

  it("reads keywords from a comma separated list", () => {
    expect(parseKeywords(" Growth, big idea,growth,, \n money ")).toEqual([
      "Growth",
      "big idea",
      "money",
    ]);
    expect(parseKeywords("a".repeat(60))[0]).toHaveLength(40);
    expect(parseKeywords(Array.from({ length: 50 }, (_, i) => `w${i}`).join(","))).toHaveLength(30);
  });
});

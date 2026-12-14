import { describe, expect, it } from "vitest";
import cropCases from "../contracts/crop-cases.json";
import {
  CAPTION_FONTS,
  CAPTION_PRESETS,
  CAPTION_PRESET_IDS,
  PLAIN_FORMAT,
  canonicalJson,
  captionSafeMargins,
  captionPreset,
  captionSettingsSchema,
  fixedCrop,
  isPlainFormat,
  renderFormatSchema,
  requestFormat,
  roundHalfEven,
  selectionFormat,
  videoPlacement,
} from "../src";

const clip = {
  aspectRatio: "9:16",
  captionsEnabled: true,
  captionStyle: "podcast",
  captionPosition: "bottom",
};

describe("caption presets", () => {
  it("offers the seven presets, each complete and valid", () => {
    expect([...CAPTION_PRESET_IDS]).toEqual([
      "minimal",
      "modern",
      "bold-creator",
      "podcast",
      "highlighted-words",
      "karaoke",
      "professional",
    ]);
    for (const id of CAPTION_PRESET_IDS) {
      expect(captionSettingsSchema.parse(CAPTION_PRESETS[id]).preset).toBe(id);
      expect(CAPTION_FONTS).toContain(CAPTION_PRESETS[id].font);
    }
  });

  it("gives the presets distinct looks, not one look under seven names", () => {
    const looks = new Set(
      CAPTION_PRESET_IDS.map((id) => {
        return canonicalJson({ ...CAPTION_PRESETS[id], preset: "" });
      }),
    );
    expect(looks.size).toBe(7);
    const modes = new Set(CAPTION_PRESET_IDS.map((id) => CAPTION_PRESETS[id].mode));
    expect(modes).toEqual(new Set(["words", "sentence", "highlight", "karaoke"]));
  });

  it("returns a copy, so a change to one clip never alters the preset", () => {
    const copy = captionPreset("modern");
    copy.keywords.push("x");
    expect(captionPreset("modern").keywords).toEqual([]);
  });

  it("moves to another position and resets the offset that belonged to the old one", () => {
    expect(captionPreset("bold-creator", "top")).toMatchObject({ position: "top", offsetPct: 0 });
    expect(captionPreset("bold-creator")).toMatchObject({ position: "middle", offsetPct: 12 });
  });
});

describe("what a clip means for rendering", () => {
  it("uses the preset and position of a clip that was never customised", () => {
    const format = selectionFormat(clip);
    expect(format.aspect).toBe("9:16");
    expect(format.captions).toMatchObject({ preset: "podcast", mode: "sentence" });
    expect(format.reframe).toBe("smart");
  });

  it("lets stored custom settings win over the preset", () => {
    const custom = { ...CAPTION_PRESETS.karaoke, sizePct: 8, color: "#FF0000" };
    expect(selectionFormat({ ...clip, captionSettings: custom }).captions).toEqual(custom);
  });

  it("ignores stored settings that no longer validate instead of failing", () => {
    const format = selectionFormat({ ...clip, captionSettings: { font: "Papyrus" } });
    expect(format.captions?.preset).toBe("podcast");
  });

  it("turns captions off and keeps the framing choice", () => {
    const format = selectionFormat({
      ...clip,
      captionsEnabled: false,
      framing: { reframe: "manual", focusX: 0.2, focusY: 0.7 },
    });
    expect(format).toMatchObject({ captions: null, reframe: "manual", focusX: 0.2, focusY: 0.7 });
    expect(renderFormatSchema.safeParse(format).success).toBe(true);
  });

  it("maps an unknown legacy style to the default look", () => {
    expect(selectionFormat({ ...clip, captionStyle: "boxed" }).captions?.preset).toBe("modern");
  });

  it("builds the format of a suggestion from the request", () => {
    expect(
      requestFormat({ aspect: "1:1", reframe: "blur", captionPreset: "karaoke" }),
    ).toMatchObject({
      aspect: "1:1",
      reframe: "blur",
      captions: { preset: "karaoke" },
    });
    expect(requestFormat({ aspect: "original", reframe: "blur", captionPreset: null })).toEqual(
      PLAIN_FORMAT,
    );
  });

  it("knows when nothing changes", () => {
    expect(isPlainFormat(PLAIN_FORMAT)).toBe(true);
    expect(isPlainFormat({ ...PLAIN_FORMAT, aspect: "9:16" })).toBe(false);
    expect(isPlainFormat(selectionFormat({ ...clip, aspectRatio: "9:16" }))).toBe(false);
  });
});

describe("canonicalJson", () => {
  it("does not depend on key order", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 1, x: 2 }], c: null } })).toBe(
      canonicalJson({ a: { c: null, d: [1, { x: 2, y: 1 }] }, b: 1 }),
    );
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: 2 }));
  });
});

describe("crop arithmetic shared with the processor", () => {
  it("gives the crop the processor gives for 112 sources, shapes and focus points", () => {
    expect(cropCases.length).toBe(112);
    for (const c of cropCases) {
      const aspect = c.aspect as "9:16" | "16:9" | "1:1" | "4:5";
      const [w, h] = c.source as [number, number];
      const [fx, fy] = c.focus as [number, number];
      expect(fixedCrop(w, h, aspect, fx, fy), JSON.stringify(c)).toEqual(c.crop);
    }
  });

  it("rounds halves to even like the processor", () => {
    expect([0.5, 1.5, 2.5, 437.5, 438.5].map(roundHalfEven)).toEqual([0, 2, 2, 438, 438]);
  });

  it("places the video inside a portrait crop, a blurred fill and a matching shape", () => {
    const crop = videoPlacement(1280, 720, "9:16", "center", 0.5, 0.5);
    expect(crop.blurred).toBe(false);
    expect(crop.video.height).toBeCloseTo(100);
    expect(crop.video.width).toBeCloseTo((1280 / 405) * 100);
    const blur = videoPlacement(1280, 720, "9:16", "blur", 0.5, 0.5);
    expect(blur.blurred).toBe(true);
    expect(blur.video.width).toBeCloseTo(100);
    expect(blur.video.top).toBeGreaterThan(30);
    expect(videoPlacement(1280, 720, "16:9", "smart", 0.5, 0.5).video.width).toBe(100);
    expect(videoPlacement(1280, 720, "original", "smart", 0.5, 0.5).blurred).toBe(false);
  });

  it("keeps captions clear of the apps' buttons on tall pictures", () => {
    expect(captionSafeMargins(1080, 1920)).toEqual([0.1, 0.14]);
    expect(captionSafeMargins(1080, 1350)).toEqual([0.05, 0.08]);
    expect(captionSafeMargins(1920, 1080)).toEqual([0.05, 0.06]);
  });
});

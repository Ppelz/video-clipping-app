import { describe, expect, it } from "vitest";
import exportPayload from "../contracts/export-payload.json";
import exportResult from "../contracts/export-result.json";
import {
  CAPTION_PRESETS,
  EXPORT_ERROR_CODES,
  EXPORT_ERROR_MESSAGES,
  exportFileName,
  exportFormat,
  exportJobPayloadSchema,
  exportProgressSchema,
  exportRequestSchema,
  exportResultSchema,
  parseExportFailure,
} from "../src";

const saved = {
  aspectRatio: "4:5",
  captionsEnabled: true,
  captionStyle: "podcast",
  captionPosition: "top",
  captionSettings: null,
  framing: { reframe: "manual", focusX: 0.2, focusY: 0.7 },
};

describe("export contracts", () => {
  it("accepts the fixtures the processor is also tested against", () => {
    expect(exportJobPayloadSchema.parse(exportPayload)).toEqual(exportPayload);
    expect(exportResultSchema.parse(exportResult)).toEqual(exportResult);
  });

  it("rejects payloads that could escape the project folder or are unusable", () => {
    for (const sourceKey of ["/etc/passwd", "a/../b.mp4", "a\\b.mp4"]) {
      expect(exportJobPayloadSchema.safeParse({ ...exportPayload, sourceKey }).success).toBe(false);
    }
    expect(exportJobPayloadSchema.safeParse({ ...exportPayload, segments: [] }).success).toBe(
      false,
    );
    expect(exportJobPayloadSchema.safeParse({ ...exportPayload, resolution: "480p" }).success).toBe(
      false,
    );
    expect(exportJobPayloadSchema.safeParse({ ...exportPayload, extra: 1 }).success).toBe(false);
  });

  it("rejects a result that has a clip ending before it starts", () => {
    const bad = {
      ...exportResult,
      segments: [{ ...exportResult.segments[0], startMs: 5000, endMs: 4000 }],
    };
    expect(exportResultSchema.safeParse(bad).success).toBe(false);
  });

  it("validates a request and fills in defaults", () => {
    const parsed = exportRequestSchema.parse({ mode: "combined", aspect: "9:16" });
    expect(parsed).toMatchObject({
      framing: "clip",
      captions: "clip",
      resolution: "1080p",
      normalizeAudio: false,
    });
    for (const bad of [
      { mode: "zip", aspect: "9:16" },
      { mode: "combined", aspect: "original" },
      { mode: "combined", aspect: "9:16", resolution: "8k" },
      { mode: "combined", aspect: "9:16", captions: "neon" },
      { mode: "combined", aspect: "9:16", clipIds: [] },
      { mode: "combined", aspect: "9:16", clipIds: ["nope"] },
      { mode: "combined", aspect: "9:16", extra: true },
    ]) {
      expect(exportRequestSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("builds each clip's format from the export settings", () => {
    const own = exportFormat(saved, { aspect: "9:16", framing: "clip", captions: "clip" });
    expect(own).toMatchObject({ aspect: "9:16", reframe: "manual", focusX: 0.2, focusY: 0.7 });
    expect(own.captions?.preset).toBe("podcast");

    const forced = exportFormat(saved, { aspect: "1:1", framing: "blur", captions: "karaoke" });
    expect(forced).toMatchObject({ aspect: "1:1", reframe: "blur", focusX: 0.5, focusY: 0.5 });
    expect(forced.captions).toEqual({ ...CAPTION_PRESETS.karaoke, keywords: [] });

    expect(
      exportFormat(saved, { aspect: "16:9", framing: "smart", captions: "none" }),
    ).toMatchObject({ reframe: "smart", captions: null });
    // A clip with captions off stays without captions when the export keeps each clip's own.
    expect(
      exportFormat(
        { ...saved, captionsEnabled: false },
        { aspect: "9:16", framing: "clip", captions: "clip" },
      ).captions,
    ).toBeNull();
  });

  it("explains every failure code and falls back for anything unknown", () => {
    for (const code of EXPORT_ERROR_CODES) {
      expect(parseExportFailure(`${code}: detail with /paths/ and ffmpeg words`)).toEqual({
        code,
        message: EXPORT_ERROR_MESSAGES[code],
      });
    }
    expect(parseExportFailure("TypeError: boom").code).toBe("render_failed");
    expect(parseExportFailure("").code).toBe("render_failed");
  });

  it("accepts progress for a clip in the middle of an export", () => {
    const progress = { stage: "rendering", percent: 40, segment: 2, segments: 3, log: [] };
    expect(exportProgressSchema.parse(progress)).toEqual(progress);
    expect(exportProgressSchema.safeParse({ ...progress, percent: 101 }).success).toBe(false);
  });

  it("makes safe file names", () => {
    expect(exportFileName('My "best" clips: part #1/2')).toBe("My best clips part 12.mp4");
    expect(exportFileName("///")).toBe("export.mp4");
    expect(exportFileName("a".repeat(200))).toHaveLength(84);
  });
});

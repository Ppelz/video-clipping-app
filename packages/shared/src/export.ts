/**
 * Exporting a composition as finished MP4 files: what a person asks for, the job the web app
 * queues, what the processor reports and returns. The processor mirrors these shapes
 * (apps/processor/src/processor/contracts.py); the JSON fixtures in contracts/ keep both in step.
 *
 * One export is one file. "Combined" joins the chosen clips into one video; "separate" makes one
 * export per clip.
 */
import { z } from "zod";
import {
  CAPTION_PRESET_IDS,
  captionPreset,
  renderFormatSchema,
  selectionFormat,
  transcriptSentenceSchema,
  type RenderFormat,
} from "./format";
import { RENDER_ERROR_CODES, renderLogSchema, RENDER_FRAMINGS } from "./render";

export const EXPORT_MODES = ["combined", "separate"] as const;
export type ExportMode = (typeof EXPORT_MODES)[number];

/** The four social shapes. An export always has an exact shape. */
export const EXPORT_ASPECTS = ["9:16", "16:9", "1:1", "4:5"] as const;
export type ExportAspect = (typeof EXPORT_ASPECTS)[number];

/** Short-edge ceilings. Never an upscale: a smaller source stays at its own size. */
export const EXPORT_JOB_RESOLUTIONS = ["720p", "1080p", "2160p"] as const;
export type ExportJobResolution = (typeof EXPORT_JOB_RESOLUTIONS)[number];
export const EXPORT_RESOLUTION_LABELS: Record<ExportJobResolution, string> = {
  "720p": "720p",
  "1080p": "1080p",
  "2160p": "4K",
};

/** "clip" uses what each clip has saved in the editor. */
export const EXPORT_FRAMINGS = ["clip", "smart", "center", "blur"] as const;
export type ExportFraming = (typeof EXPORT_FRAMINGS)[number];

/** Limits on one export. A single clip is limited by MAX_RENDER_MS in render.ts. */
export const MAX_EXPORT_CLIPS = 100;
export const MAX_EXPORT_MS = 60 * 60 * 1000;
/** A source must be at least this many pixels on its short edge for 4K to mean anything. */
export const MIN_4K_SHORT_EDGE = 2160;

export const exportSettingsSchema = z.strictObject({
  mode: z.enum(EXPORT_MODES),
  aspect: z.enum(EXPORT_ASPECTS),
  framing: z.enum(EXPORT_FRAMINGS).default("clip"),
  /** "clip" keeps each clip's saved captions, "none" removes them, or pick a preset for all. */
  captions: z.enum(["clip", "none", ...CAPTION_PRESET_IDS]).default("clip"),
  resolution: z.enum(EXPORT_JOB_RESOLUTIONS).default("1080p"),
  normalizeAudio: z.boolean().default(false),
});
export type ExportSettings = z.infer<typeof exportSettingsSchema>;

export const exportRequestSchema = exportSettingsSchema.extend({
  /** Which of the composition's clips to export. Omitted means every clip marked for export. */
  clipIds: z.array(z.uuid()).min(1).max(MAX_EXPORT_CLIPS).optional(),
});
export type ExportRequest = z.infer<typeof exportRequestSchema>;

/** The format one clip is rendered with inside an export. */
export function exportFormat(
  clip: Parameters<typeof selectionFormat>[0],
  settings: Pick<ExportSettings, "aspect" | "framing" | "captions">,
): RenderFormat {
  const own = selectionFormat(clip);
  const captions =
    settings.captions === "clip"
      ? own.captions
      : settings.captions === "none"
        ? null
        : captionPreset(settings.captions);
  const keepOwn = settings.framing === "clip";
  return {
    aspect: settings.aspect,
    reframe: settings.framing === "clip" ? own.reframe : settings.framing,
    focusX: keepOwn ? own.focusX : 0.5,
    focusY: keepOwn ? own.focusY : 0.5,
    captions,
  };
}

const storageKey = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !value.includes("\0") &&
      !value.split("/").includes(".."),
    "must be a relative storage path",
  );

export const exportSegmentSchema = z.strictObject({
  title: z.string().min(1).max(200),
  startMs: z.int().min(0),
  endMs: z.int().min(1),
  format: renderFormatSchema,
  /** Sentences with word times that overlap this clip, in source time. Used for captions. */
  transcript: z.array(transcriptSentenceSchema).max(3000),
});
export type ExportSegment = z.infer<typeof exportSegmentSchema>;

export const exportJobPayloadSchema = z.strictObject({
  sourceKey: storageKey,
  /** Folder for the outputs: export.mp4 and thumbnail.jpg are written inside it. */
  outputPrefix: storageKey,
  resolution: z.enum(EXPORT_JOB_RESOLUTIONS),
  normalizeAudio: z.boolean(),
  segments: z.array(exportSegmentSchema).min(1).max(MAX_EXPORT_CLIPS),
});
export type ExportJobPayload = z.infer<typeof exportJobPayloadSchema>;

export const EXPORT_STAGES = ["preparing", "rendering", "joining", "checking", "storing"] as const;
export type ExportStage = (typeof EXPORT_STAGES)[number];

export const exportProgressSchema = z.strictObject({
  stage: z.enum(EXPORT_STAGES),
  percent: z.int().min(0).max(100),
  /** The clip being rendered (1 based) and how many there are. */
  segment: z.int().min(0),
  segments: z.int().min(1),
  log: renderLogSchema,
});

export const exportResultSchema = z
  .strictObject({
    videoKey: storageKey,
    thumbnailKey: storageKey,
    sizeBytes: z.int().positive(),
    thumbnailBytes: z.int().positive(),
    durationMs: z.int().positive(),
    width: z.int().positive(),
    height: z.int().positive(),
    videoCodec: z.string().min(1),
    audioCodec: z.string().min(1).nullable(),
    audioNormalized: z.boolean(),
    /** What was cut for each clip, in order. */
    segments: z
      .array(
        z.strictObject({
          startMs: z.int().min(0),
          endMs: z.int().min(1),
          durationMs: z.int().positive(),
          captionCues: z.int().min(0),
          framing: z.enum(RENDER_FRAMINGS),
        }),
      )
      .min(1),
    log: renderLogSchema,
  })
  .refine((result) => result.segments.every((s) => s.endMs > s.startMs), "end must be after start");
export type ExportResult = z.infer<typeof exportResultSchema>;

export const EXPORT_ERROR_CODES = [
  ...RENDER_ERROR_CODES,
  "join_failed",
  "resolution_unavailable",
] as const;
export type ExportErrorCode = (typeof EXPORT_ERROR_CODES)[number];

/** Plain explanations, safe to show people. The processor's own text is only logged. */
export const EXPORT_ERROR_MESSAGES: Record<ExportErrorCode, string> = {
  invalid_range: "One of the clips has start and end times that can't be cut from this video.",
  source_missing: "The original video could not be found in storage.",
  source_unreadable: "The original video could not be read, so the export could not be made.",
  render_failed: "The export could not be rendered. Try again.",
  output_invalid: "The exported file failed its checks and was discarded. Try again.",
  storage_failed: "The finished export could not be saved to storage. Try again.",
  render_timeout: "Rendering took too long and was stopped. Try fewer clips or a lower resolution.",
  captions_failed:
    "Captions could not be added to one of the clips. Try again or turn captions off.",
  join_failed: "The clips could not be joined into one video. Try again.",
  resolution_unavailable: "4K export is not available on this server.",
};

/** A failed job's reason reads "code: message". Anything else is an internal failure. */
export function parseExportFailure(reason: string): { code: ExportErrorCode; message: string } {
  const match = /^([a-z_0-9]+): ([\s\S]+)$/.exec(reason);
  const code = EXPORT_ERROR_CODES.find((c) => c === match?.[1]);
  if (code) return { code, message: EXPORT_ERROR_MESSAGES[code] };
  return { code: "render_failed", message: EXPORT_ERROR_MESSAGES.render_failed };
}

/** A file name a person would want: the export's title with anything awkward removed. */
export function exportFileName(title: string): string {
  const cleaned = title
    .replace(/[^\p{L}\p{N} ._-]+/gu, "")
    .trim()
    .slice(0, 80);
  return `${cleaned || "export"}.mp4`;
}

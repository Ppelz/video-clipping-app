/**
 * Rendering one clip from a source video: the job the web app queues, what the processor
 * reports while it works, and what it returns. The processor mirrors these shapes
 * (apps/processor/src/processor/contracts.py); the JSON fixtures in contracts/ keep both in step.
 */
import { z } from "zod";
import {
  CAPTION_PRESET_IDS,
  FORMAT_ASPECTS,
  REFRAME_MODES,
  renderFormatSchema,
  transcriptSentenceSchema,
} from "./format";

/** "source" keeps the video's own size. The others are a ceiling on height: never upscaled. */
export const RENDER_RESOLUTIONS = ["source", "2160p", "1080p", "720p", "480p"] as const;
/** What a person may ask a single clip render for. 4K is only offered through exports. */
export const CLIP_RENDER_RESOLUTIONS = ["source", "1080p", "720p", "480p"] as const;
export type RenderResolution = (typeof RENDER_RESOLUTIONS)[number];

/** Target lengths in seconds. A target is a ceiling, never a length to pad or stretch to. */
export const CLIP_PRESETS = [15, 30, 45, 60, 90] as const;
export type ClipPreset = (typeof CLIP_PRESETS)[number];

/** Shortest and longest clip the pipeline will render. */
export const MIN_RENDER_MS = 500;
export const MAX_RENDER_MS = 15 * 60 * 1000;
/** How much of a clip a preview shows. */
export const PREVIEW_MS = 6000;

export const RENDER_STAGES = ["preparing", "trimming", "checking", "storing"] as const;
export type RenderStage = (typeof RENDER_STAGES)[number];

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

export const renderJobPayloadSchema = z.strictObject({
  sourceKey: storageKey,
  /** Folder for the outputs: clip.mp4 and thumbnail.jpg are written inside it. */
  outputPrefix: storageKey,
  startMs: z.int().min(0),
  endMs: z.int().min(1),
  resolution: z.enum(RENDER_RESOLUTIONS),
  normalizeAudio: z.boolean(),
  /** Aspect ratio, reframing and captions. See format.ts. */
  format: renderFormatSchema,
  /** The sentences (with word times) that overlap the clip, in source time. Used for captions. */
  transcript: z.array(transcriptSentenceSchema).max(3000),
});
export type RenderJobPayload = z.infer<typeof renderJobPayloadSchema>;

export const renderLogEntrySchema = z.strictObject({
  at: z.string().max(40),
  level: z.enum(["info", "warning", "error"]),
  message: z.string().max(500),
});
export type RenderLogEntry = z.infer<typeof renderLogEntrySchema>;
export const renderLogSchema = z.array(renderLogEntrySchema).max(200);

export const renderProgressSchema = z.strictObject({
  stage: z.enum(RENDER_STAGES),
  percent: z.int().min(0).max(100),
  log: renderLogSchema,
});

export const RENDER_FRAMINGS = ["original", "center", "manual", "tracked", "blur"] as const;
export type RenderFraming = (typeof RENDER_FRAMINGS)[number];

export const renderResultSchema = z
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
    /** The range actually cut, after any rounding at the very end of the source. */
    startMs: z.int().min(0),
    endMs: z.int().min(1),
    audioNormalized: z.boolean(),
    /** Caption lines burned into the picture; 0 when captions were off or nobody speaks. */
    captionCues: z.int().min(0),
    /** How the picture was fitted: unchanged, a fixed crop, a face-following crop, or blurred fill. */
    framing: z.enum(RENDER_FRAMINGS),
    log: renderLogSchema,
  })
  .refine((result) => result.endMs > result.startMs, "end must be after start");
export type RenderResult = z.infer<typeof renderResultSchema>;

export const RENDER_ERROR_CODES = [
  "invalid_range",
  "source_missing",
  "source_unreadable",
  "render_failed",
  "output_invalid",
  "storage_failed",
  "render_timeout",
  "captions_failed",
] as const;
export type RenderErrorCode = (typeof RENDER_ERROR_CODES)[number];

/** Plain explanations, safe to show people. The processor's own text is only logged. */
export const RENDER_ERROR_MESSAGES: Record<RenderErrorCode, string> = {
  invalid_range: "The chosen start and end times can't be cut from this video.",
  source_missing: "The original video could not be found in storage.",
  source_unreadable: "The original video could not be read, so this clip could not be cut.",
  render_failed: "The clip could not be rendered. Try again.",
  output_invalid: "The rendered file failed its checks and was discarded. Try again.",
  storage_failed: "The finished clip could not be saved to storage. Try again.",
  render_timeout:
    "Rendering took too long and was stopped. Try a shorter clip or lower resolution.",
  captions_failed: "The captions could not be added to this clip. Try again or turn captions off.",
};

/** A failed job's reason reads "code: message". Anything else is an internal failure. */
export function parseRenderFailure(reason: string): { code: RenderErrorCode; message: string } {
  const match = /^([a-z_]+): ([\s\S]+)$/.exec(reason);
  const code = RENDER_ERROR_CODES.find((c) => c === match?.[1]);
  if (code) return { code, message: RENDER_ERROR_MESSAGES[code] };
  return { code: "render_failed", message: RENDER_ERROR_MESSAGES.render_failed };
}

/** What a person asks for. Times come from a suggestion or one of their own clips. */
export const renderRequestSchema = z
  .strictObject({
    suggestionIds: z.array(z.uuid()).max(20).default([]),
    selectionIds: z.array(z.uuid()).max(20).default([]),
    resolution: z.enum(CLIP_RENDER_RESOLUTIONS).default("source"),
    normalizeAudio: z.boolean().default(false),
    /** Optional ceiling in seconds; see CLIP_PRESETS. Omitted means natural length. */
    preset: z
      .number()
      .refine((value) => CLIP_PRESETS.some((preset) => preset === value), "unknown preset")
      .optional(),
    /**
     * Shape and captions for suggestions. Clips from the editor are rendered with the settings
     * saved on them, so this does not apply to them.
     */
    aspect: z.enum(FORMAT_ASPECTS).default("original"),
    reframe: z.enum(REFRAME_MODES).default("smart"),
    captionPreset: z.enum(CAPTION_PRESET_IDS).nullable().default(null),
    /** A short sample (about six seconds) at low resolution, to check the look before exporting. */
    preview: z.boolean().default(false),
    /** Where a preview starts, in source time. */
    previewFromMs: z.int().min(0).optional(),
  })
  .refine((request) => request.suggestionIds.length + request.selectionIds.length > 0, {
    message: "Choose at least one clip.",
  })
  .refine((request) => request.suggestionIds.length + request.selectionIds.length <= 20, {
    message: "Render at most 20 clips at a time.",
  });
export type RenderRequest = z.infer<typeof renderRequestSchema>;

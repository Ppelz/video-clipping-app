import { z } from "zod";
import {
  CAPTION_POSITIONS,
  CAPTION_PRESET_IDS,
  captionSettingsSchema,
  framingSchema,
} from "./format";

/** Containers the processor accepts. Browsers may not be able to preview MKV. */
export const UPLOAD_EXTENSIONS = ["mp4", "mov", "m4v", "webm", "mkv"] as const;
export type UploadExtension = (typeof UPLOAD_EXTENSIONS)[number];

/** The content type each file is stored with. */
export const CONTENT_TYPES: Record<UploadExtension, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
};

/** What browsers and servers actually report for these files. */
const ACCEPTED_MIME_TYPES = new Set([
  ...Object.values(CONTENT_TYPES),
  "video/x-m4v",
  "video/matroska",
  "video/mkv",
]);
export const ASPECT_RATIOS = ["9:16", "4:5", "1:1", "16:9"] as const;
/** A caption style is one of the caption presets (see format.ts). */
export const CAPTION_STYLES = CAPTION_PRESET_IDS;
export const EXPORT_RESOLUTIONS = ["720p", "1080p", "2160p"] as const;
export const MIN_CLIP_MS = 500;
export const MAX_CLIPS = 100;

export type AspectRatio = (typeof ASPECT_RATIOS)[number];
export type CaptionStyle = (typeof CAPTION_STYLES)[number];
export type ExportResolution = (typeof EXPORT_RESOLUTIONS)[number];

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

export const isUploadExtension = (value: string): value is UploadExtension =>
  (UPLOAD_EXTENSIONS as readonly string[]).includes(value);

/**
 * Returns a user-facing reason the file cannot be uploaded, or null. This only checks
 * what the client claims; the stored bytes are verified after upload.
 */
export function uploadProblem(
  file: { name: string; size: number; type?: string },
  maxBytes: number,
) {
  const extension = fileExtension(file.name);
  const list = UPLOAD_EXTENSIONS.map((e) => e.toUpperCase()).join(", ");
  if (!isUploadExtension(extension)) return `Choose an ${list} file.`;
  // Browsers often report nothing for MKV, so a missing type is allowed.
  if (
    file.type &&
    file.type !== "application/octet-stream" &&
    !ACCEPTED_MIME_TYPES.has(file.type)
  ) {
    return `That file is reported as ${file.type}, which isn't a supported video type.`;
  }
  if (file.size <= 0) return "That file is empty.";
  if (file.size > maxBytes) {
    return `That file is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`;
  }
  return null;
}

const title = z
  .string()
  .trim()
  .min(1, "Enter a title.")
  .max(120, "Keep the title under 120 characters.");

/**
 * Browsers send a bare file name. A path or a control character is never legitimate, so it is
 * refused rather than cleaned up: the name is shown back to people and used in download names.
 */
// eslint-disable-next-line no-control-regex
const FORBIDDEN_IN_FILE_NAME = /[/\\\u0000-\u001f\u007f]/;

export const createProjectSchema = z.strictObject({
  title,
  fileName: z
    .string()
    .min(1)
    .max(255)
    .refine((name) => !FORBIDDEN_IN_FILE_NAME.test(name), {
      message: "The file name can't contain slashes or control characters.",
    }),
  sizeBytes: z.int().positive(),
  contentType: z.string().max(100).optional(),
});

export const clipInputSchema = z
  .strictObject({
    id: z.uuid().optional(),
    title,
    startMs: z.int().nonnegative(),
    endMs: z.int().positive(),
    aspectRatio: z.enum(ASPECT_RATIOS),
    captionsEnabled: z.boolean(),
    captionStyle: z.enum(CAPTION_STYLES),
    captionPosition: z.enum(CAPTION_POSITIONS),
    /** Full caption settings once customised; null means the preset as it ships. */
    captionSettings: captionSettingsSchema.nullable().optional(),
    /** How the picture is fitted to the aspect ratio; null means smart reframing. */
    framing: framingSchema.nullable().optional(),
    selected: z.boolean(),
  })
  .refine((clip) => clip.endMs - clip.startMs >= MIN_CLIP_MS, {
    message: "A clip must be at least half a second long.",
    path: ["endMs"],
  });

/** The whole ordered list is saved at once; `version` detects edits from another tab. */
export const saveClipsSchema = z.strictObject({
  projectId: z.uuid(),
  /** Defaults to the project's first composition. */
  compositionId: z.uuid().optional(),
  version: z.int().nonnegative(),
  clips: z.array(clipInputSchema).max(MAX_CLIPS),
});

export const compositionTitleSchema = z.string().trim().min(1).max(120);

export const preferencesSchema = z.object({
  displayName: z.string().trim().max(80),
  defaultAspectRatio: z.enum(ASPECT_RATIOS),
  defaultCaptions: z.boolean(),
});

export type ClipInput = z.infer<typeof clipInputSchema>;
export type SaveClipsInput = z.infer<typeof saveClipsSchema>;

/**
 * How a clip is framed and captioned when it is rendered: output aspect ratio, how the picture is
 * fitted to it, and the caption look. Presets are resolved to complete, explicit settings here
 * (and in the editor); the processor only ever receives explicit values, so what a preset means
 * never depends on which side reads it. The processor mirrors these shapes in
 * apps/processor/src/processor/contracts.py.
 *
 * Sizes are relative so they hold at any resolution: font size is a percentage of the OUTPUT
 * height, outline and shadow are a percentage of the font size, offsets a percentage of height.
 */
import { z } from "zod";

/** "original" keeps the source's own shape. The others are the social formats. */
export const FORMAT_ASPECTS = ["original", "9:16", "16:9", "1:1", "4:5"] as const;
export type FormatAspect = (typeof FORMAT_ASPECTS)[number];

/**
 * smart: follow the most prominent face; centre when none is found.
 * center: a fixed centred crop. manual: a fixed crop around the chosen focus point.
 * blur: the whole picture, uncropped, over a blurred copy of itself.
 */
export const REFRAME_MODES = ["smart", "center", "manual", "blur"] as const;
export type ReframeMode = (typeof REFRAME_MODES)[number];

/** words: a few at a time. sentence: whole lines. highlight: lines with the spoken word coloured. karaoke: words fill in as spoken. */
export const CAPTION_MODES = ["words", "sentence", "highlight", "karaoke"] as const;
export type CaptionMode = (typeof CAPTION_MODES)[number];

export const CAPTION_PRESET_IDS = [
  "minimal",
  "modern",
  "bold-creator",
  "podcast",
  "highlighted-words",
  "karaoke",
  "professional",
] as const;
export type CaptionPresetId = (typeof CAPTION_PRESET_IDS)[number];

/** Fonts that ship with the processor. Anything else could silently fall back to another face. */
export const CAPTION_FONTS = [
  "Inter",
  "Anton",
  "Archivo Black",
  "DejaVu Sans",
  "DejaVu Serif",
] as const;
export type CaptionFont = (typeof CAPTION_FONTS)[number];

export const CAPTION_POSITIONS = ["top", "middle", "bottom"] as const;
export type CaptionPosition = (typeof CAPTION_POSITIONS)[number];

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #FFFFFF.");
const keyword = z.string().trim().min(1).max(40);

export const captionSettingsSchema = z.strictObject({
  /** The preset these settings started from, for display. The values below are what count. */
  preset: z.enum(CAPTION_PRESET_IDS),
  mode: z.enum(CAPTION_MODES),
  font: z.enum(CAPTION_FONTS),
  bold: z.boolean(),
  uppercase: z.boolean(),
  /** Percent of the output height. */
  sizePct: z.number().min(2).max(10),
  color: hexColor,
  highlightColor: hexColor,
  backgroundColor: hexColor,
  /** 0 means no background box. */
  backgroundOpacity: z.number().min(0).max(1),
  outlineColor: hexColor,
  /** Percent of the font size. 0 means no outline. */
  outlineWidth: z.number().min(0).max(20),
  /** Percent of the font size. 0 means no shadow. */
  shadowDepth: z.number().min(0).max(20),
  position: z.enum(CAPTION_POSITIONS),
  /** Percent of the output height; positive moves the captions down. */
  offsetPct: z.number().min(-30).max(30),
  /** Words shown together in the "words", "highlight" and "karaoke" modes. */
  wordsPerCaption: z.int().min(1).max(8),
  /** Where "sentence" captions wrap. */
  maxCharsPerLine: z.int().min(10).max(48),
  /** Shifts every caption in time; positive shows them later. */
  timingOffsetMs: z.int().min(-2000).max(2000),
  /** Words to colour with the highlight colour in every mode. */
  keywords: z.array(keyword).max(30),
  /** Also highlight numbers and distinctive words found automatically. */
  autoKeywords: z.boolean(),
  /** Restore capitals and sentence punctuation the transcript is missing. */
  punctuation: z.boolean(),
});
export type CaptionSettings = z.infer<typeof captionSettingsSchema>;

const base = (): Pick<
  CaptionSettings,
  | "bold"
  | "uppercase"
  | "backgroundColor"
  | "backgroundOpacity"
  | "outlineColor"
  | "position"
  | "offsetPct"
  | "timingOffsetMs"
  | "keywords"
  | "autoKeywords"
  | "punctuation"
> => ({
  bold: true,
  uppercase: false,
  backgroundColor: "#000000",
  backgroundOpacity: 0,
  outlineColor: "#000000",
  position: "bottom",
  offsetPct: 0,
  timingOffsetMs: 0,
  keywords: [],
  autoKeywords: false,
  punctuation: true,
});

export const CAPTION_PRESETS: Record<CaptionPresetId, CaptionSettings> = {
  minimal: {
    ...base(),
    preset: "minimal",
    mode: "sentence",
    font: "Inter",
    bold: false,
    sizePct: 3.8,
    color: "#FFFFFF",
    highlightColor: "#FFFFFF",
    outlineWidth: 0,
    shadowDepth: 10,
    wordsPerCaption: 3,
    maxCharsPerLine: 32,
  },
  modern: {
    ...base(),
    preset: "modern",
    mode: "words",
    font: "Inter",
    sizePct: 5.2,
    color: "#FFFFFF",
    highlightColor: "#FFFFFF",
    outlineWidth: 6,
    shadowDepth: 8,
    wordsPerCaption: 3,
    maxCharsPerLine: 24,
    offsetPct: -6,
  },
  "bold-creator": {
    ...base(),
    preset: "bold-creator",
    mode: "words",
    font: "Anton",
    bold: false,
    uppercase: true,
    sizePct: 7.2,
    color: "#FFE600",
    highlightColor: "#FFFFFF",
    outlineWidth: 12,
    shadowDepth: 6,
    wordsPerCaption: 2,
    maxCharsPerLine: 18,
    position: "middle",
    offsetPct: 12,
  },
  podcast: {
    ...base(),
    preset: "podcast",
    mode: "sentence",
    font: "Inter",
    sizePct: 3.6,
    color: "#FFFFFF",
    highlightColor: "#FFFFFF",
    backgroundOpacity: 0.72,
    outlineWidth: 0,
    shadowDepth: 0,
    wordsPerCaption: 4,
    maxCharsPerLine: 30,
  },
  "highlighted-words": {
    ...base(),
    preset: "highlighted-words",
    mode: "highlight",
    font: "Inter",
    sizePct: 5,
    color: "#FFFFFF",
    highlightColor: "#FFD60A",
    outlineWidth: 8,
    shadowDepth: 5,
    wordsPerCaption: 4,
    maxCharsPerLine: 22,
    offsetPct: -6,
  },
  karaoke: {
    ...base(),
    preset: "karaoke",
    mode: "karaoke",
    font: "Archivo Black",
    bold: false,
    sizePct: 5.2,
    color: "#FFFFFF",
    highlightColor: "#00E5FF",
    outlineWidth: 8,
    shadowDepth: 4,
    wordsPerCaption: 4,
    maxCharsPerLine: 22,
    offsetPct: -6,
  },
  professional: {
    ...base(),
    preset: "professional",
    mode: "sentence",
    font: "DejaVu Sans",
    bold: false,
    sizePct: 3.3,
    color: "#FFFFFF",
    highlightColor: "#FFFFFF",
    outlineWidth: 10,
    shadowDepth: 0,
    wordsPerCaption: 6,
    maxCharsPerLine: 42,
  },
};

export const CAPTION_PRESET_LABELS: Record<CaptionPresetId, string> = {
  minimal: "Minimal",
  modern: "Modern",
  "bold-creator": "Bold creator",
  podcast: "Podcast",
  "highlighted-words": "Highlighted words",
  karaoke: "Karaoke",
  professional: "Professional subtitles",
};

export const DEFAULT_CAPTION_PRESET: CaptionPresetId = "modern";

export const framingSchema = z.strictObject({
  reframe: z.enum(REFRAME_MODES),
  /** Where a manual crop is centred, or where a blurred-fill picture sits. 0 to 1 across/down. */
  focusX: z.number().min(0).max(1),
  focusY: z.number().min(0).max(1),
});
export type Framing = z.infer<typeof framingSchema>;
export const DEFAULT_FRAMING: Framing = { reframe: "smart", focusX: 0.5, focusY: 0.5 };

/** Everything the renderer needs to frame and caption a clip. */
export const renderFormatSchema = z.strictObject({
  aspect: z.enum(FORMAT_ASPECTS),
  reframe: z.enum(REFRAME_MODES),
  focusX: z.number().min(0).max(1),
  focusY: z.number().min(0).max(1),
  captions: captionSettingsSchema.nullable(),
});
export type RenderFormat = z.infer<typeof renderFormatSchema>;

/** Today's behaviour: the source's own shape and no captions. */
export const PLAIN_FORMAT: RenderFormat = {
  aspect: "original",
  reframe: "center",
  focusX: 0.5,
  focusY: 0.5,
  captions: null,
};

/** A preset's settings, optionally moved to another vertical position. */
export function captionPreset(id: CaptionPresetId, position?: CaptionPosition): CaptionSettings {
  const settings = { ...CAPTION_PRESETS[id], keywords: [] };
  if (position && position !== settings.position) return { ...settings, position, offsetPct: 0 };
  return settings;
}

/** What a saved clip means for rendering. Stored custom settings win over the preset. */
export function selectionFormat(clip: {
  aspectRatio: string;
  captionsEnabled: boolean;
  captionStyle: string;
  captionPosition: string;
  captionSettings?: unknown;
  framing?: unknown;
}): RenderFormat {
  const aspect = FORMAT_ASPECTS.find((a) => a === clip.aspectRatio) ?? "original";
  const framing = framingSchema.safeParse(clip.framing);
  const stored = captionSettingsSchema.safeParse(clip.captionSettings);
  const preset =
    CAPTION_PRESET_IDS.find((id) => id === clip.captionStyle) ?? DEFAULT_CAPTION_PRESET;
  const position = CAPTION_POSITIONS.find((p) => p === clip.captionPosition) ?? "bottom";
  const f = framing.success ? framing.data : DEFAULT_FRAMING;
  return {
    aspect,
    reframe: aspect === "original" ? "center" : f.reframe,
    focusX: f.focusX,
    focusY: f.focusY,
    captions: !clip.captionsEnabled
      ? null
      : stored.success
        ? stored.data
        : captionPreset(preset, position),
  };
}

/** The format for a suggestion that has no saved clip, from the render request. */
export function requestFormat(request: {
  aspect: FormatAspect;
  reframe: ReframeMode;
  captionPreset: CaptionPresetId | null;
}): RenderFormat {
  return {
    aspect: request.aspect,
    reframe: request.aspect === "original" ? "center" : request.reframe,
    focusX: 0.5,
    focusY: 0.5,
    captions: request.captionPreset ? captionPreset(request.captionPreset) : null,
  };
}

/** True when the format changes nothing about the picture or sound track. */
export const isPlainFormat = (format: RenderFormat) =>
  format.aspect === "original" && format.captions === null;

/** Same settings, same text: object keys are sorted so the hash does not depend on key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Output sizes are chosen by the short edge: these are its ceilings. */
export const SHORT_EDGE_CAPS = { "2160p": 2160, "1080p": 1080, "720p": 720, "480p": 480 } as const;

/** Aspect ratio as width/height. */
export const ASPECT_VALUES: Record<Exclude<FormatAspect, "original">, number> = {
  "9:16": 9 / 16,
  "16:9": 16 / 9,
  "1:1": 1,
  "4:5": 4 / 5,
};

/** Transcript text handed to the renderer, in source time. */
export const transcriptWordSchema = z.strictObject({
  startMs: z.int().min(0),
  endMs: z.int().min(0),
  text: z.string().min(1).max(80),
});
export const transcriptSentenceSchema = z.strictObject({
  startMs: z.int().min(0),
  endMs: z.int().min(0),
  text: z.string().max(4000),
  /** Empty when the provider returned no word times; the renderer then estimates them. */
  words: z.array(transcriptWordSchema).max(1000),
});
export type TranscriptSentence = z.infer<typeof transcriptSentenceSchema>;

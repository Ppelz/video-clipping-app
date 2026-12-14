/**
 * Reading and changing a clip's caption and framing settings in the editor. A clip that was
 * never customised stores nothing but its preset and position; the first change writes the
 * complete settings, which is what the renderer uses.
 */
import {
  CAPTION_PRESET_IDS,
  CAPTION_POSITIONS,
  DEFAULT_CAPTION_PRESET,
  DEFAULT_FRAMING,
  captionPreset,
  captionSettingsSchema,
  framingSchema,
  type CaptionPresetId,
  type CaptionSettings,
  type Framing,
} from "@clipping/shared";

export interface FormatFields {
  captionStyle: string;
  captionPosition: string;
  captionSettings?: unknown;
  framing?: unknown;
}

export function effectiveCaptions(clip: FormatFields): CaptionSettings {
  const stored = captionSettingsSchema.safeParse(clip.captionSettings);
  if (stored.success) return stored.data;
  const preset =
    CAPTION_PRESET_IDS.find((id) => id === clip.captionStyle) ?? DEFAULT_CAPTION_PRESET;
  const position = CAPTION_POSITIONS.find((p) => p === clip.captionPosition);
  return captionPreset(preset, position);
}

export function effectiveFraming(clip: FormatFields): Framing {
  const stored = framingSchema.safeParse(clip.framing);
  return stored.success ? stored.data : DEFAULT_FRAMING;
}

/** The clip fields that change when the caption settings do. */
export function captionPatch(settings: CaptionSettings) {
  return {
    captionSettings: settings,
    captionStyle: settings.preset,
    captionPosition: settings.position,
  };
}

export const presetPatch = (id: CaptionPresetId) => captionPatch(captionPreset(id));

export function changeCaptions(clip: FormatFields, change: Partial<CaptionSettings>) {
  return captionPatch({ ...effectiveCaptions(clip), ...change });
}

export function changeFraming(clip: FormatFields, change: Partial<Framing>): { framing: Framing } {
  const next = { ...effectiveFraming(clip), ...change };
  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  return { framing: { ...next, focusX: clamp(next.focusX), focusY: clamp(next.focusY) } };
}

/** "growth, big idea" to ["growth", "big idea"]: trimmed, no empties or repeats, at most 30. */
export function parseKeywords(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[,\n]/)) {
    const word = raw.trim().slice(0, 40);
    const key = word.toLowerCase();
    if (word && !seen.has(key)) {
      seen.add(key);
      out.push(word);
    }
  }
  return out.slice(0, 30);
}

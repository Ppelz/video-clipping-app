/**
 * Length presets. A preset is a ceiling, never a target to pad or stretch to, and it is only
 * applied when the clip can end cleanly: at the end of a spoken sentence. Otherwise the clip
 * keeps the length that preserves its meaning, and the reason is reported.
 */
export interface Span {
  startMs: number;
  endMs: number;
}

export type FitReason = "natural" | "within" | "shortened" | "kept_natural";

export interface Fit extends Span {
  reason: FitReason;
  /** Shown to the person; null when nothing needs saying. */
  note: string | null;
}

/** A shortened clip must keep at least this share of the preset, or it has lost its point. */
const MIN_SHARE = 0.6;
/** Speech is cut a little after the last word so it does not sound clipped. */
const TAIL_MS = 300;
/** Close enough to the ceiling to count as within it. */
const SLACK_MS = 250;

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export function fitToPreset(
  clip: Span,
  presetSeconds: number | undefined,
  sentences: readonly Span[],
): Fit {
  if (presetSeconds === undefined) return { ...clip, reason: "natural", note: null };
  const limit = presetSeconds * 1000;
  const length = clip.endMs - clip.startMs;
  if (length <= limit + SLACK_MS) {
    return {
      ...clip,
      reason: "within",
      note: `Already within ${presetSeconds} s, so its length is unchanged.`,
    };
  }

  const ceiling = clip.startMs + limit;
  const floor = clip.startMs + limit * MIN_SHARE;
  const ending = sentences
    .filter((s) => s.endMs > floor && s.endMs <= ceiling && s.endMs < clip.endMs)
    .reduce<Span | undefined>((best, s) => (!best || s.endMs > best.endMs ? s : best), undefined);

  if (!ending) {
    return {
      ...clip,
      reason: "kept_natural",
      note:
        sentences.length === 0
          ? `Kept at ${seconds(length)}: there is no transcript to find a clean ending near ${presetSeconds} s.`
          : `Kept at ${seconds(length)}: no sentence ends between ${seconds(limit * MIN_SHARE)} and ${presetSeconds} s, so cutting there would stop mid-sentence.`,
    };
  }
  const endMs = Math.min(ending.endMs + TAIL_MS, ceiling);
  return {
    startMs: clip.startMs,
    endMs,
    reason: "shortened",
    note: `Shortened from ${seconds(length)} to ${seconds(endMs - clip.startMs)} so it ends with a complete sentence. Check that the ending still makes sense.`,
  };
}

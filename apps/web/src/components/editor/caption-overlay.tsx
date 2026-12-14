import { captionSafeMargins, type CaptionSettings } from "@clipping/shared";
import type { CSSProperties } from "react";

/**
 * An approximation of the burned-in captions, drawn over the preview with the same settings.
 * Sizes are shares of the picture height, as in the export. Letter shapes and wrapping are the
 * browser's, so the real preview render is the exact check.
 */
const FAMILIES: Record<CaptionSettings["font"], string> = {
  Inter: "Inter, system-ui, sans-serif",
  Anton: "Anton, Impact, 'Arial Narrow', sans-serif",
  "Archivo Black": "'Archivo Black', 'Arial Black', sans-serif",
  "DejaVu Sans": "'DejaVu Sans', Verdana, sans-serif",
  "DejaVu Serif": "'DejaVu Serif', Georgia, serif",
};
const SAMPLE = ["Your", "words,", "your", "style"];
/** The subtitle font size is a line height; the letters themselves are a little smaller. */
const EM_SHARE = 0.85;

const rgba = (hex: string, alpha: number) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
};

export function CaptionOverlay({
  settings,
  ratio,
}: {
  settings: CaptionSettings;
  /** Width over height of the picture the captions sit on. */
  ratio: number;
}) {
  const [top, bottom] = captionSafeMargins(ratio, 1);
  const base =
    settings.position === "top"
      ? top * 100
      : settings.position === "middle"
        ? 50
        : (1 - bottom) * 100;
  const y = Math.min(98, Math.max(2, base + settings.offsetPct));
  const shift =
    settings.position === "top" ? "0" : settings.position === "middle" ? "-50%" : "-100%";
  const fontCqh = settings.sizePct * EM_SHARE;
  const px = (share: number) => `${(share / 100) * fontCqh}cqh`;

  const count =
    settings.mode === "sentence" ? SAMPLE.length : Math.min(settings.wordsPerCaption, 4);
  const words = SAMPLE.slice(0, Math.max(1, count));
  const keywords = settings.keywords.map((k) => k.toLowerCase());
  const active = settings.mode === "highlight" || settings.mode === "karaoke" ? 1 : -1;
  const boxed = settings.backgroundOpacity > 0;

  const text: CSSProperties = {
    fontFamily: FAMILIES[settings.font],
    fontWeight: settings.bold ? 700 : 400,
    textTransform: settings.uppercase ? "uppercase" : "none",
    fontSize: `${fontCqh}cqh`,
    lineHeight: 1.2,
    color: settings.color,
    ...(boxed
      ? {
          background: rgba(settings.backgroundColor, settings.backgroundOpacity),
          padding: "0.1em 0.3em",
        }
      : settings.outlineWidth > 0
        ? {
            WebkitTextStroke: `${(settings.outlineWidth / 100) * fontCqh * 2}cqh ${settings.outlineColor}`,
            paintOrder: "stroke fill",
          }
        : {}),
    ...(settings.shadowDepth > 0
      ? { textShadow: `${px(settings.shadowDepth)} ${px(settings.shadowDepth)} 0 rgba(0,0,0,0.55)` }
      : {}),
  };

  return (
    <p
      aria-hidden
      data-testid="caption-preview"
      className="pointer-events-none absolute inset-x-[6%] text-center"
      style={{ top: `${y}%`, transform: `translateY(${shift})` }}
    >
      <span style={text} className="box-decoration-clone">
        {words.map((word, index) => {
          const highlighted =
            index === active ||
            keywords.includes(word.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase());
          return (
            <span key={word} style={highlighted ? { color: settings.highlightColor } : undefined}>
              {index > 0 && " "}
              {word}
            </span>
          );
        })}
      </span>
    </p>
  );
}

/**
 * The crop arithmetic the processor uses (apps/processor/src/processor/reframe/geometry.py),
 * so the editor can draw the same crop it will get. contracts/crop-cases.json is checked from
 * both languages. Python rounds halves to even; so does `roundHalfEven` here.
 */
import { ASPECT_VALUES, type FormatAspect, type ReframeMode } from "./format";

export function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Relative to the output picture, in percent, for positioning a video element inside it. */
export interface Placement {
  left: number;
  top: number;
  width: number;
  height: number;
}

const SAME_SHAPE_TOLERANCE = 0.01;

export function cropSize(srcW: number, srcH: number, ratio: number): [number, number] {
  if (srcW / srcH > ratio) return [roundHalfEven(srcH * ratio), srcH];
  return [srcW, roundHalfEven(srcW / ratio)];
}

export function isSameShape(srcW: number, srcH: number, aspect: Exclude<FormatAspect, "original">) {
  const ratio = ASPECT_VALUES[aspect];
  return Math.abs(srcW / srcH - ratio) / ratio < SAME_SHAPE_TOLERANCE;
}

const clampOrigin = (center: number, crop: number, source: number) =>
  roundHalfEven(Math.min(Math.max(center - crop / 2, 0), source - crop));

/** A crop of the target shape around a focus point (0 to 1 across, 0 to 1 down). */
export function fixedCrop(
  srcW: number,
  srcH: number,
  aspect: Exclude<FormatAspect, "original">,
  focusX: number,
  focusY: number,
): Rect {
  if (isSameShape(srcW, srcH, aspect)) return { x: 0, y: 0, width: srcW, height: srcH };
  const [width, height] = cropSize(srcW, srcH, ASPECT_VALUES[aspect]);
  return {
    x: clampOrigin(focusX * srcW, width, srcW),
    y: clampOrigin(focusY * srcH, height, srcH),
    width,
    height,
  };
}

/** Where the whole source video sits inside the output picture, so a preview can draw the crop. */
export function videoPlacement(
  srcW: number,
  srcH: number,
  aspect: FormatAspect,
  reframe: ReframeMode,
  focusX: number,
  focusY: number,
): { video: Placement; blurred: boolean } {
  const whole: Placement = { left: 0, top: 0, width: 100, height: 100 };
  if (aspect === "original") return { video: whole, blurred: false };
  if (isSameShape(srcW, srcH, aspect)) return { video: whole, blurred: false };
  if (reframe === "blur") {
    const ratio = ASPECT_VALUES[aspect];
    const [baseW, baseH] = srcW / srcH > ratio ? [srcW, srcW / ratio] : [srcH * ratio, srcH];
    return {
      blurred: true,
      video: {
        left: ((baseW - srcW) / 2 / baseW) * 100,
        top: ((focusY * (baseH - srcH)) / baseH) * 100,
        width: (srcW / baseW) * 100,
        height: (srcH / baseH) * 100,
      },
    };
  }
  const crop = fixedCrop(srcW, srcH, aspect, focusX, focusY);
  return {
    blurred: false,
    video: {
      left: (-crop.x / crop.width) * 100,
      top: (-crop.y / crop.height) * 100,
      width: (srcW / crop.width) * 100,
      height: (srcH / crop.height) * 100,
    },
  };
}

/** Margins that keep captions clear of the buttons social apps draw: [top, bottom] as a share of height. */
export function captionSafeMargins(width: number, height: number): [number, number] {
  const ratio = width / height;
  if (ratio <= 0.6) return [0.1, 0.14];
  if (ratio <= 0.85) return [0.05, 0.08];
  return [0.05, 0.06];
}

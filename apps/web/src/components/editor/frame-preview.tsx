"use client";

import {
  ASPECT_VALUES,
  cropSize,
  videoPlacement,
  type CaptionSettings,
  type Framing,
} from "@clipping/shared";
import { useEffect, useRef, type PointerEvent, type ReactNode, type RefObject } from "react";
import { CaptionOverlay } from "./caption-overlay";

type Aspect = keyof typeof ASPECT_VALUES;

/**
 * The picture as it will be framed: the same crop (or blurred fill) the export uses, with the
 * captions drawn over it. Smart framing follows a face during export, which a still preview
 * cannot show, so it is drawn as a centred crop. With manual framing the picture can be dragged.
 */
export function FramePreview({
  video,
  src,
  playing,
  currentMs,
  aspect,
  framing,
  captions,
  source,
  onFocus,
  onVideoProps,
  children,
}: {
  video: RefObject<HTMLVideoElement | null>;
  src: string;
  playing: boolean;
  currentMs: number;
  aspect: Aspect;
  framing: Framing;
  captions: CaptionSettings | null;
  source: { width: number; height: number } | null;
  onFocus: (focusX: number, focusY: number) => void;
  onVideoProps: React.ComponentProps<"video">;
  children?: ReactNode;
}) {
  const ratio = ASPECT_VALUES[aspect];
  const background = useRef<HTMLVideoElement>(null);
  const drag = useRef<{ x: number; y: number; fx: number; fy: number } | null>(null);
  const placement = source
    ? videoPlacement(
        source.width,
        source.height,
        aspect,
        framing.reframe,
        framing.focusX,
        framing.focusY,
      )
    : null;
  const style = placement
    ? {
        left: `${placement.video.left}%`,
        top: `${placement.video.top}%`,
        width: `${placement.video.width}%`,
        height: `${placement.video.height}%`,
      }
    : { left: 0, top: 0, width: "100%", height: "100%" };

  // The blurred background is a second copy of the video that follows the first.
  useEffect(() => {
    const copy = background.current;
    if (!copy || !placement?.blurred) return;
    if (Math.abs(copy.currentTime * 1000 - currentMs) > 300) copy.currentTime = currentMs / 1000;
    if (playing) void copy.play().catch(() => undefined);
    else copy.pause();
  }, [currentMs, playing, placement?.blurred]);

  const movable = Boolean(source) && (framing.reframe === "manual" || framing.reframe === "blur");

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (!movable) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY, fx: framing.focusX, fy: framing.focusY };
  }
  function moveDrag(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (!start || !source) return;
    const box = event.currentTarget.getBoundingClientRect();
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (framing.reframe === "manual") {
      const [cropW, cropH] = cropSize(source.width, source.height, ratio);
      // How far the picture slides for one unit of focus, in preview pixels.
      const perX = (source.width / cropW) * box.width;
      const perY = (source.height / cropH) * box.height;
      onFocus(
        cropW < source.width ? start.fx - dx / perX : start.fx,
        cropH < source.height ? start.fy - dy / perY : start.fy,
      );
    } else {
      const baseH = source.width / ratio >= source.height ? source.width / ratio : source.height;
      const room = ((baseH - source.height) / baseH) * box.height;
      onFocus(start.fx, room > 0 ? start.fy + dy / room : start.fy);
    }
  }

  return (
    <div
      data-testid="frame-preview"
      data-reframe={framing.reframe}
      className="relative max-w-full touch-none overflow-hidden rounded bg-black"
      style={{
        aspectRatio: ratio,
        width: `min(100%, calc(min(26rem, 55vh) * ${ratio}))`,
        containerType: "size",
        cursor: movable ? "grab" : undefined,
      }}
      onPointerDown={startDrag}
      onPointerMove={moveDrag}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
    >
      {placement?.blurred && (
        <video
          ref={background}
          src={src}
          muted
          playsInline
          preload="metadata"
          aria-hidden
          className="absolute inset-0 size-full scale-125 object-cover opacity-70 blur-2xl"
        />
      )}
      <video
        ref={video}
        src={src}
        playsInline
        preload="metadata"
        className="absolute max-w-none object-fill"
        style={style}
        {...onVideoProps}
      />
      {captions && <CaptionOverlay settings={captions} ratio={ratio} />}
      {children}
    </div>
  );
}

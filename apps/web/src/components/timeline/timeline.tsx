"use client";

import { MIN_CLIP_MS } from "@clipping/shared";
import { formatTimecode } from "@/lib/format";
import { cn } from "@/lib/utils";

export interface Range {
  key: string;
  startMs: number;
  endMs: number;
  label: string;
}

type Edge = "start" | "end";

/**
 * The source video as a strip. Click to seek; drag the amber brackets of the active
 * range to trim it, or focus a bracket and use the arrow keys (Shift for 1 s steps).
 */
export function Timeline({
  durationMs,
  currentMs,
  ranges,
  activeKey,
  onSeek,
  onSelect,
  onTrim,
}: {
  durationMs: number;
  currentMs: number;
  ranges: Range[];
  activeKey?: string;
  onSeek: (ms: number) => void;
  onSelect?: (key: string) => void;
  onTrim: (key: string, startMs: number, endMs: number) => void;
}) {
  const percent = (ms: number) => `${(Math.min(Math.max(ms, 0), durationMs) / durationMs) * 100}%`;

  const timeAt = (clientX: number, track: Element) => {
    const box = track.getBoundingClientRect();
    return Math.round(Math.min(Math.max((clientX - box.left) / box.width, 0), 1) * durationMs);
  };

  const trim = (range: Range, edge: Edge, ms: number) => {
    const startMs =
      edge === "start" ? Math.min(Math.max(ms, 0), range.endMs - MIN_CLIP_MS) : range.startMs;
    const endMs =
      edge === "end"
        ? Math.max(Math.min(ms, durationMs), range.startMs + MIN_CLIP_MS)
        : range.endMs;
    onTrim(range.key, startMs, endMs);
    onSeek(edge === "start" ? startMs : endMs);
  };

  const ticks = Array.from({ length: 5 }, (_, i) => (durationMs / 4) * i);
  const active = ranges.find((r) => r.key === activeKey);

  return (
    <div className="select-none">
      <div
        className="relative h-16 touch-none rounded-md border bg-background [background-image:repeating-linear-gradient(90deg,var(--raised)_0_2px,transparent_2px_14px)]"
        onPointerDown={(e) => onSeek(timeAt(e.clientX, e.currentTarget))}
      >
        {ranges.map((range) => (
          <button
            key={range.key}
            type="button"
            aria-label={`Select ${range.label}`}
            aria-pressed={range.key === activeKey}
            onClick={() => onSelect?.(range.key)}
            className={cn(
              "absolute inset-y-1 rounded-sm border",
              range.key === activeKey
                ? "border-primary bg-primary/25"
                : "border-primary/35 bg-primary/10",
            )}
            style={{ left: percent(range.startMs), width: percent(range.endMs - range.startMs) }}
          />
        ))}
        {active &&
          (["start", "end"] as const).map((edge) => {
            const value = edge === "start" ? active.startMs : active.endMs;
            return (
              <div
                key={edge}
                role="slider"
                tabIndex={0}
                aria-label={`Clip ${edge}`}
                aria-valuemin={0}
                aria-valuemax={durationMs}
                aria-valuenow={value}
                aria-valuetext={formatTimecode(value)}
                className={cn(
                  "absolute inset-y-0 z-10 w-3.5 cursor-ew-resize bg-primary",
                  edge === "start" ? "-translate-x-full rounded-l-md" : "rounded-r-md",
                )}
                style={{ left: percent(value) }}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  e.currentTarget.setPointerCapture(e.pointerId);
                }}
                onPointerMove={(e) => {
                  if (e.currentTarget.hasPointerCapture(e.pointerId))
                    trim(active, edge, timeAt(e.clientX, e.currentTarget.parentElement!));
                }}
                onKeyDown={(e) => {
                  const direction = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
                  if (!direction) return;
                  e.preventDefault();
                  trim(active, edge, value + direction * (e.shiftKey ? 1000 : 100));
                }}
              >
                <span
                  aria-hidden
                  className="absolute top-1/2 left-1/2 h-5 w-0.5 -translate-1/2 bg-primary-foreground/60"
                />
              </div>
            );
          })}
        <div
          aria-hidden
          className="pointer-events-none absolute -inset-y-1 z-20 w-0.5 -translate-x-1/2 bg-playhead"
          style={{ left: percent(currentMs) }}
        />
      </div>
      <div
        aria-hidden
        className="mt-1.5 flex justify-between text-[11px] text-muted-foreground tabular-nums"
      >
        {ticks.map((ms) => (
          <span key={ms}>{formatTimecode(ms)}</span>
        ))}
      </div>
    </div>
  );
}

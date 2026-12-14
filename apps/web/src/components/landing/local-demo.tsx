"use client";

import { uploadProblem } from "@clipping/shared";
import { FileVideo, Upload } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Timeline } from "@/components/timeline/timeline";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { formatBytes, formatTimecode } from "@/lib/format";
import { cn } from "@/lib/utils";

/** A real try-out: the chosen file is read by the browser and never uploaded. */
export function LocalDemo({ maxBytes, ctaHref }: { maxBytes: number; ctaHref: string }) {
  const input = useRef<HTMLInputElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [file, setFile] = useState<{ url: string; name: string; size: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [durationMs, setDuration] = useState(0);
  const [currentMs, setCurrent] = useState(0);
  const [range, setRange] = useState({ startMs: 0, endMs: 0 });

  useEffect(
    () => () => {
      if (file) URL.revokeObjectURL(file.url);
    },
    [file],
  );

  const choose = (chosen: File | undefined) => {
    if (!chosen) return;
    const problem = uploadProblem(chosen, maxBytes);
    setError(problem);
    if (problem) return;
    setDuration(0);
    setFile({ url: URL.createObjectURL(chosen), name: chosen.name, size: chosen.size });
  };

  const seek = (ms: number) => {
    if (video.current) video.current.currentTime = ms / 1000;
    setCurrent(ms);
  };

  return (
    <div className="rounded-xl border bg-surface">
      <input
        ref={input}
        type="file"
        accept="video/mp4,video/quicktime,video/webm,.m4v"
        className="sr-only"
        aria-label="Try a video"
        onChange={(e) => choose(e.target.files?.[0])}
      />
      {!file ? (
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            choose(e.dataTransfer.files[0]);
          }}
          className={cn(
            "m-3 rounded-lg border border-dashed border-input px-4 py-12 text-center transition-colors",
            dragging && "border-primary bg-primary/5",
          )}
        >
          <Upload aria-hidden className="mx-auto mb-3 size-6 text-primary" />
          <p className="font-medium">Try it with a video of your own</p>
          <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
            Drop a file to mark a clip and preview it vertically. It stays on your device.
          </p>
          <Button className="mt-4" variant="outline" onClick={() => input.current?.click()}>
            Browse files
          </Button>
        </div>
      ) : (
        <div className="space-y-4 p-3 sm:p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <p className="flex min-w-0 items-center gap-2">
              <FileVideo aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate">{file.name}</span>
              <span className="shrink-0 text-muted-foreground">{formatBytes(file.size)}</span>
            </p>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setFile(null);
                setError(null);
              }}
            >
              Remove
            </Button>
          </div>
          <div className="mx-auto aspect-[9/16] h-80 overflow-hidden rounded-md border bg-black">
            <video
              ref={video}
              src={file.url}
              className="size-full object-cover"
              controls
              playsInline
              onLoadedMetadata={(e) => {
                const ms = Math.round(e.currentTarget.duration * 1000);
                if (!Number.isFinite(ms)) return setError("This file doesn't report its length.");
                setDuration(ms);
                setRange({ startMs: Math.round(ms * 0.2), endMs: Math.round(ms * 0.5) });
              }}
              onTimeUpdate={(e) => setCurrent(e.currentTarget.currentTime * 1000)}
              onError={() => setError("Your browser can't play this file. Try an MP4 (H.264).")}
            />
          </div>
          {durationMs > 0 && (
            <>
              <Timeline
                durationMs={durationMs}
                currentMs={currentMs}
                activeKey="demo"
                ranges={[{ key: "demo", label: "demo clip", ...range }]}
                onSeek={seek}
                onTrim={(_, startMs, endMs) => setRange({ startMs, endMs })}
              />
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm tabular-nums">
                  Clip {formatTimecode(range.startMs)} to {formatTimecode(range.endMs)}
                  <span className="text-muted-foreground">
                    {" "}
                    · {formatTimecode(range.endMs - range.startMs)}
                  </span>
                </p>
                <Button asChild size="sm">
                  <Link href={ctaHref}>Upload it to a project</Link>
                </Button>
              </div>
            </>
          )}
        </div>
      )}
      {error && (
        <Alert variant="destructive" className="m-3 w-auto">
          {error}
        </Alert>
      )}
    </div>
  );
}

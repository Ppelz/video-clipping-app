"use client";

import {
  DEFAULT_CAPTION_PRESET,
  MAX_CLIPS,
  MIN_CLIP_MS,
  captionPreset,
  type AspectRatio,
  type CaptionPosition,
  type CaptionSettings,
  type CaptionStyle,
  type ClipInput,
  type Framing,
} from "@clipping/shared";
import { ArrowDown, ArrowUp, Copy, Pause, Play, Plus, Scissors, Trash2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, useTransition } from "react";
import { Timeline } from "@/components/timeline/timeline";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/feedback";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { formatTimecode, parseTimecode } from "@/lib/format";
import { cn } from "@/lib/utils";
import { effectiveCaptions, effectiveFraming, changeFraming } from "@/lib/clip-format";
import { saveClipsAction } from "@/server/projects/actions";
import { FormatPanel } from "./format-panel";
import { FramePreview } from "./frame-preview";
import { RealPreview } from "./real-preview";

export type EditorClip = ClipInput & { key: string };

/** The server's schema is strict, so the client-only key is removed. */
function toInput(clip: EditorClip): ClipInput {
  const input: Partial<EditorClip> = { ...clip };
  delete input.key;
  return input as ClipInput;
}

/** A time field that accepts typing and applies on Enter or blur. */
function TimeField({
  id,
  label,
  value,
  onCommit,
}: {
  id: string;
  label: string;
  value: number;
  onCommit: (ms: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    const parsed = draft === null ? null : parseTimecode(draft);
    if (parsed !== null) onCommit(parsed);
    setDraft(null);
  };
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        className="tabular-nums"
        inputMode="decimal"
        value={draft ?? formatTimecode(value)}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
      />
    </div>
  );
}

export function ClipEditor({
  projectId,
  durationMs,
  initialVersion,
  initialClips,
  defaults,
  source,
}: {
  projectId: string;
  durationMs: number;
  initialVersion: number;
  initialClips: EditorClip[];
  defaults: { aspectRatio: AspectRatio; captionsEnabled: boolean };
  /** The video's picture size, used to draw the crop. Null if it was never read. */
  source: { width: number; height: number } | null;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const stopAt = useRef<number | null>(null);
  const [clips, setClips] = useState(initialClips);
  const [activeKey, setActive] = useState(initialClips[0]?.key);
  const [version, setVersion] = useState(initialVersion);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState<{ error?: string; saved?: boolean }>({});
  const [currentMs, setCurrent] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [videoError, setVideoError] = useState(false);
  const [saving, startSaving] = useTransition();
  const active = clips.find((c) => c.key === activeKey);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const change = (next: EditorClip[]) => {
    setClips(next);
    setDirty(true);
    setStatus({});
  };
  const patch = (key: string, values: Partial<EditorClip>) =>
    change(clips.map((c) => (c.key === key ? { ...c, ...values } : c)));

  const seek = (ms: number) => {
    const clamped = Math.min(Math.max(ms, 0), durationMs);
    stopAt.current = null;
    if (video.current) video.current.currentTime = clamped / 1000;
    setCurrent(clamped);
  };
  const select = (key: string) => {
    setActive(key);
    const clip = clips.find((c) => c.key === key);
    if (clip) seek(clip.startMs);
  };

  const togglePlay = () => {
    const player = video.current;
    if (!player) return;
    if (!player.paused) return player.pause();
    if (active) {
      if (currentMs < active.startMs || currentMs >= active.endMs - 50)
        player.currentTime = active.startMs / 1000;
      stopAt.current = active.endMs;
    }
    void player.play().catch(() => setVideoError(true));
  };

  const add = () => {
    const startMs = Math.min(Math.round(currentMs), Math.max(0, durationMs - MIN_CLIP_MS));
    const clip: EditorClip = {
      key: `new-${Date.now()}-${clips.length}`,
      title: `Clip ${clips.length + 1}`,
      startMs,
      endMs: Math.min(durationMs, startMs + 15_000),
      aspectRatio: defaults.aspectRatio,
      captionsEnabled: defaults.captionsEnabled,
      captionStyle: DEFAULT_CAPTION_PRESET,
      captionPosition: captionPreset(DEFAULT_CAPTION_PRESET).position,
      captionSettings: null,
      framing: null,
      selected: true,
    };
    change([...clips, clip]);
    setActive(clip.key);
  };

  const move = (index: number, by: -1 | 1) => {
    const next = [...clips];
    const [item] = next.splice(index, 1);
    next.splice(index + by, 0, item!);
    change(next);
  };

  const remove = (key: string) => {
    const index = clips.findIndex((c) => c.key === key);
    const next = clips.filter((c) => c.key !== key);
    change(next);
    setActive(next[Math.min(index, next.length - 1)]?.key);
  };

  const trim = (key: string, startMs: number, endMs: number) => {
    stopAt.current = null;
    patch(key, { startMs, endMs });
  };
  const setEdge = (edge: "start" | "end", ms: number) => {
    if (!active) return;
    if (edge === "start")
      trim(active.key, Math.max(0, Math.min(ms, active.endMs - MIN_CLIP_MS)), active.endMs);
    else
      trim(
        active.key,
        active.startMs,
        Math.min(durationMs, Math.max(ms, active.startMs + MIN_CLIP_MS)),
      );
  };

  const save = () =>
    startSaving(async () => {
      const activeIndex = clips.findIndex((c) => c.key === activeKey);
      const result = await saveClipsAction({
        projectId,
        version,
        clips: clips.map(toInput),
      }).catch(() => ({
        ok: false as const,
        error: "The server couldn't be reached. Your edits are still here.",
      }));
      if (!result.ok) return setStatus({ error: result.error });
      const saved = result.clips.map((c) => ({
        key: c.id,
        id: c.id,
        title: c.title,
        startMs: c.startMs,
        endMs: c.endMs,
        selected: c.selected,
        aspectRatio: c.aspectRatio as AspectRatio,
        captionsEnabled: c.captionsEnabled,
        captionStyle: c.captionStyle as CaptionStyle,
        captionPosition: c.captionPosition as CaptionPosition,
        captionSettings: (c.captionSettings as CaptionSettings | null) ?? null,
        framing: (c.framing as Framing | null) ?? null,
      }));
      setClips(saved);
      setActive(saved[activeIndex]?.key);
      setVersion(result.version);
      setDirty(false);
      setStatus({ saved: true });
    });

  const framing = active ? effectiveFraming(active) : undefined;
  const captions = active?.captionsEnabled ? effectiveCaptions(active) : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-end gap-3">
        <p aria-live="polite" className="mr-auto text-sm text-muted-foreground">
          {saving
            ? "Saving…"
            : dirty
              ? "Unsaved changes"
              : status.saved
                ? "Saved"
                : "All changes saved"}
        </p>
        <Button asChild variant="outline" size="sm">
          <Link
            href={`/dashboard/projects/${projectId}/export`}
            onClick={(e) => {
              if (dirty && !window.confirm("Leave without saving your changes?"))
                e.preventDefault();
            }}
          >
            Export
          </Link>
        </Button>
        <Button size="sm" onClick={save} disabled={!dirty || saving}>
          Save changes
        </Button>
      </div>
      {status.error && <Alert variant="destructive">{status.error}</Alert>}

      {/* Phones: preview, timeline, clips, settings. Wide screens: three columns. */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_19rem] lg:grid-rows-[auto_1fr] 2xl:grid-cols-[16rem_minmax(0,1fr)_19rem]">
        <div className="min-w-0 space-y-3 lg:col-start-1 lg:row-start-1 2xl:col-start-2">
          <Panel className="flex justify-center bg-background p-3">
            <FramePreview
              video={video}
              src={`/api/projects/${projectId}/video`}
              playing={playing}
              currentMs={currentMs}
              aspect={active?.aspectRatio ?? "16:9"}
              framing={framing ?? effectiveFraming({ captionStyle: "", captionPosition: "" })}
              captions={captions}
              source={source}
              onFocus={(focusX, focusY) =>
                active && patch(active.key, changeFraming(active, { focusX, focusY }))
              }
              onVideoProps={{
                onClick: togglePlay,
                onPlay: () => setPlaying(true),
                onPause: () => setPlaying(false),
                onError: () => setVideoError(true),
                // Open on the selected clip rather than the start of the source.
                onLoadedMetadata: () => active && seek(active.startMs),
                onTimeUpdate: (e) => {
                  const ms = e.currentTarget.currentTime * 1000;
                  setCurrent(ms);
                  if (stopAt.current !== null && ms >= stopAt.current) {
                    stopAt.current = null;
                    e.currentTarget.pause();
                  }
                },
              }}
            />
          </Panel>
          {videoError && (
            <Alert variant="destructive">
              This browser can&apos;t play the video, so preview is unavailable.
            </Alert>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={togglePlay}>
              {playing ? <Pause aria-hidden /> : <Play aria-hidden />}
              {playing ? "Pause" : active ? "Play clip" : "Play"}
            </Button>
            <span className="text-sm tabular-nums">
              {formatTimecode(currentMs)}{" "}
              <span className="text-muted-foreground">/ {formatTimecode(durationMs)}</span>
            </span>
            <div className="ml-auto flex gap-2">
              <Button
                variant="ghost"
                size="sm"
                disabled={!active}
                onClick={() => setEdge("start", Math.round(currentMs))}
              >
                Set start here
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={!active}
                onClick={() => setEdge("end", Math.round(currentMs))}
              >
                Set end here
              </Button>
            </div>
          </div>
          <Timeline
            durationMs={durationMs}
            currentMs={currentMs}
            activeKey={activeKey}
            ranges={clips.map((c) => ({
              key: c.key,
              startMs: c.startMs,
              endMs: c.endMs,
              label: c.title,
            }))}
            onSeek={seek}
            onSelect={setActive}
            onTrim={trim}
          />
        </div>

        <Panel className="self-start lg:col-start-1 lg:row-start-2 2xl:row-start-1">
          <PanelHeader
            title="Clip order"
            action={
              <Button
                variant="outline"
                size="sm"
                onClick={add}
                disabled={clips.length >= MAX_CLIPS}
              >
                <Plus aria-hidden /> Add clip
              </Button>
            }
          />
          {clips.length === 0 ? (
            <EmptyState
              icon={Scissors}
              title="No clips yet"
              description="Move to a good moment, then add a clip."
            />
          ) : (
            <ol className="divide-y">
              {clips.map((clip, index) => (
                <li
                  key={clip.key}
                  className={cn(
                    "flex items-center gap-1 pr-2",
                    clip.key === activeKey && "bg-raised",
                  )}
                >
                  <button
                    type="button"
                    aria-current={clip.key === activeKey}
                    onClick={() => select(clip.key)}
                    className="min-w-0 flex-1 px-3 py-2 text-left"
                  >
                    <span className="block truncate text-sm">
                      {index + 1}. {clip.title}
                    </span>
                    <span className="block text-xs text-muted-foreground tabular-nums">
                      {formatTimecode(clip.endMs - clip.startMs)}, {clip.aspectRatio}
                    </span>
                  </button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Move ${clip.title} up`}
                    disabled={index === 0}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUp />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Move ${clip.title} down`}
                    disabled={index === clips.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDown />
                  </Button>
                </li>
              ))}
            </ol>
          )}
        </Panel>

        <Panel className="self-start lg:col-start-2 lg:row-span-2 lg:row-start-1 2xl:col-start-3">
          <PanelHeader title="Clip settings" />
          {!active ? (
            <p className="p-4 text-sm text-muted-foreground">
              Add or select a clip to change its settings.
            </p>
          ) : (
            <div className="space-y-4 p-4">
              <div className="space-y-1.5">
                <Label htmlFor="clip-title">Title</Label>
                <Input
                  id="clip-title"
                  value={active.title}
                  maxLength={120}
                  onChange={(e) => patch(active.key, { title: e.target.value })}
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <TimeField
                  key={`s-${active.key}`}
                  id="clip-start"
                  label="Start"
                  value={active.startMs}
                  onCommit={(ms) => setEdge("start", ms)}
                />
                <TimeField
                  key={`e-${active.key}`}
                  id="clip-end"
                  label="End"
                  value={active.endMs}
                  onCommit={(ms) => setEdge("end", ms)}
                />
              </div>
              <FormatPanel
                clip={active}
                hasSource={source !== null}
                patch={(values) => patch(active.key, values)}
              />
              <RealPreview
                projectId={projectId}
                clipId={active.id}
                fromMs={Math.min(Math.max(currentMs, active.startMs), active.endMs)}
                disabledReason={
                  !active.id
                    ? "Save this clip first."
                    : dirty
                      ? "Save your changes first; the preview uses what is saved."
                      : null
                }
              />
              <label className="flex items-center gap-2 border-t pt-4 text-sm">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={active.selected}
                  onChange={(e) => patch(active.key, { selected: e.target.checked })}
                />
                Include in export
              </label>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={clips.length >= MAX_CLIPS}
                  onClick={() => {
                    const copy = {
                      ...active,
                      id: undefined,
                      key: `new-${Date.now()}`,
                      title: `${active.title.slice(0, 113)} copy`,
                    };
                    change(clips.flatMap((c) => (c.key === active.key ? [c, copy] : [c])));
                    setActive(copy.key);
                  }}
                >
                  <Copy aria-hidden /> Duplicate
                </Button>
                <Button variant="danger" size="sm" onClick={() => remove(active.key)}>
                  <Trash2 aria-hidden /> Remove
                </Button>
              </div>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}

"use client";

import {
  CAPTION_PRESET_IDS,
  CAPTION_PRESET_LABELS,
  CLIP_PRESETS,
  FORMAT_ASPECTS,
  REFRAME_MODES,
  CLIP_RENDER_RESOLUTIONS,
} from "@clipping/shared";
import {
  AlertTriangle,
  ChevronDown,
  Clapperboard,
  Download,
  Film,
  Loader2,
  Play,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Badge, EmptyState, Progress, Skeleton } from "@/components/ui/feedback";
import { Select } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { apiFetch } from "@/lib/api-client";
import { formatBytes, formatTimecode } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { RenderView } from "@/server/clips/service";
import { useRenders, type RenderOptions } from "./renders-context";

type List = { queueReachable: boolean; renders: (RenderView & { outOfDate: boolean })[] };
const POLL_MS = 2000;

const resolutionLabels: Record<(typeof CLIP_RENDER_RESOLUTIONS)[number], string> = {
  source: "Original size",
  "1080p": "Up to 1080p",
  "720p": "Up to 720p",
  "480p": "Up to 480p",
};
const aspectLabels: Record<(typeof FORMAT_ASPECTS)[number], string> = {
  original: "Original shape",
  "9:16": "9:16 vertical",
  "16:9": "16:9 landscape",
  "1:1": "1:1 square",
  "4:5": "4:5 feed",
};
const reframeLabels: Record<(typeof REFRAME_MODES)[number], string> = {
  smart: "Follow the main person",
  center: "Centre",
  manual: "Centre (set position in the editor)",
  blur: "Blurred background",
};
const framingLabels: Record<string, string> = {
  center: "centred crop",
  manual: "chosen position",
  tracked: "following the person",
  blur: "blurred background",
};
const stageLabels: Record<string, string> = {
  preparing: "Reading the video",
  trimming: "Cutting and encoding",
  checking: "Checking the result",
  storing: "Saving to storage",
  retrying: "A step failed. Trying again shortly",
};

export function RendersPanel({
  projectId,
  ready,
  clips,
}: {
  projectId: string;
  ready: boolean;
  clips: { id: string; selected: boolean }[];
}) {
  const { options, setOptions, revision, busy, error, notice, request } = useRenders();
  const [list, setList] = useState<List>();
  const [loadError, setLoadError] = useState<string>();
  const url = `/api/projects/${projectId}/renders`;

  const load = useCallback(async () => {
    try {
      setList(await apiFetch<List>(url));
      setLoadError(undefined);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Could not load the rendered clips.");
    }
  }, [url]);

  useEffect(() => {
    // Fetching when the page opens and whenever clips are queued is the point of this effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load, revision]);

  const active = list?.renders.some((r) => r.status === "PENDING" || r.status === "RUNNING");
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, load]);

  const ticked = clips.filter((clip) => clip.selected);
  return (
    <Panel>
      <PanelHeader
        title="Rendered clips"
        description="Cut from the original video as MP4 (H.264 and AAC), with the aspect ratio and captions you chose."
        action={
          ready && (
            <Button
              size="sm"
              disabled={busy || ticked.length === 0}
              onClick={() => void request({ selectionIds: ticked.map((c) => c.id) })}
            >
              {busy ? (
                <Loader2 aria-hidden className="animate-spin" />
              ) : (
                <Clapperboard aria-hidden />
              )}
              {busy ? "Queuing…" : `Render ticked clips (${ticked.length})`}
            </Button>
          )
        }
      />
      {ready && <OptionsBar options={options} onChange={setOptions} />}
      <div className="space-y-3 p-4 empty:hidden">
        {error && <Alert variant="destructive">{error}</Alert>}
        {notice && <Alert aria-live="polite">{notice}</Alert>}
        {loadError && <Alert variant="destructive">{loadError}</Alert>}
        {list && !list.queueReachable && (
          <Alert>The job queue can&apos;t be reached, so progress may be out of date.</Alert>
        )}
      </div>
      {!list ? (
        <div className="space-y-2 p-4" aria-busy="true" aria-label="Loading rendered clips">
          <Skeleton className="h-16" />
        </div>
      ) : list.renders.length === 0 ? (
        <EmptyState
          icon={Film}
          title="No rendered clips yet"
          description={
            ready
              ? "Tick clips above, or choose Render on a suggestion, to cut them from the video."
              : "Clips can be rendered once the video is ready."
          }
        />
      ) : (
        <ul className="divide-y border-t" aria-label="Rendered clips">
          {list.renders.map((render) => (
            <RenderItem key={render.id} render={render} projectId={projectId} onChanged={load} />
          ))}
        </ul>
      )}
    </Panel>
  );
}

function OptionsBar({
  options,
  onChange,
}: {
  options: RenderOptions;
  onChange: (options: RenderOptions) => void;
}) {
  return (
    <div className="grid gap-3 border-t px-4 py-3 sm:grid-cols-3">
      <div className="space-y-1.5">
        <Label htmlFor="render-resolution">Size</Label>
        <Select
          id="render-resolution"
          value={options.resolution}
          onChange={(e) =>
            onChange({ ...options, resolution: e.target.value as RenderOptions["resolution"] })
          }
        >
          {CLIP_RENDER_RESOLUTIONS.map((r) => (
            <option key={r} value={r}>
              {resolutionLabels[r]}
            </option>
          ))}
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="render-preset">Length</Label>
        <Select
          id="render-preset"
          value={options.preset ?? ""}
          onChange={(e) =>
            onChange({
              ...options,
              preset: e.target.value
                ? (Number(e.target.value) as RenderOptions["preset"])
                : undefined,
            })
          }
        >
          <option value="">Natural length</option>
          {CLIP_PRESETS.map((p) => (
            <option key={p} value={p}>
              Up to {p} s, if a sentence ends there
            </option>
          ))}
        </Select>
      </div>
      <label className="flex items-end gap-2 pb-2 text-sm">
        <input
          type="checkbox"
          className="size-4 accent-primary"
          checked={options.normalizeAudio}
          onChange={(e) => onChange({ ...options, normalizeAudio: e.target.checked })}
        />
        Even out the volume
      </label>
      <div className="space-y-1.5">
        <Label htmlFor="render-aspect">Shape (suggestions)</Label>
        <Select
          id="render-aspect"
          value={options.aspect}
          onChange={(e) =>
            onChange({ ...options, aspect: e.target.value as RenderOptions["aspect"] })
          }
        >
          {FORMAT_ASPECTS.map((a) => (
            <option key={a} value={a}>
              {aspectLabels[a]}
            </option>
          ))}
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="render-reframe">Framing</Label>
        <Select
          id="render-reframe"
          value={options.reframe}
          disabled={options.aspect === "original"}
          onChange={(e) =>
            onChange({ ...options, reframe: e.target.value as RenderOptions["reframe"] })
          }
        >
          {REFRAME_MODES.filter((m) => m !== "manual").map((m) => (
            <option key={m} value={m}>
              {reframeLabels[m]}
            </option>
          ))}
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="render-captions">Captions</Label>
        <Select
          id="render-captions"
          value={options.captionPreset ?? ""}
          onChange={(e) =>
            onChange({
              ...options,
              captionPreset: e.target.value
                ? (e.target.value as RenderOptions["captionPreset"])
                : null,
            })
          }
        >
          <option value="">No captions</option>
          {CAPTION_PRESET_IDS.map((id) => (
            <option key={id} value={id}>
              {CAPTION_PRESET_LABELS[id]}
            </option>
          ))}
        </Select>
      </div>
      <p className="text-xs text-muted-foreground sm:col-span-3">
        Shape, framing and captions apply to suggestions. Your own clips are rendered with the
        settings saved in the editor.
      </p>
    </div>
  );
}

function RenderItem({
  render,
  projectId,
  onChanged,
}: {
  render: RenderView & { outOfDate: boolean };
  projectId: string;
  onChanged: () => Promise<void>;
}) {
  const [playing, setPlaying] = useState(false);
  const [details, setDetails] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();
  const working_ = render.status === "PENDING" || render.status === "RUNNING";
  const url = `/api/projects/${projectId}/renders/${render.id}`;

  async function act(path: string, method: string) {
    setWorking(true);
    setError(undefined);
    try {
      await apiFetch(`${url}${path}`, { method });
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work.");
    } finally {
      setWorking(false);
      setConfirming(false);
    }
  }

  const seconds = ((render.durationMs ?? render.endMs - render.startMs) / 1000).toFixed(1);
  return (
    <li
      className="space-y-3 px-4 py-4"
      data-testid="render"
      data-render-id={render.id}
      data-status={render.status}
    >
      <div className="flex items-start gap-3">
        <div className="flex h-14 w-24 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-raised">
          {render.thumbnailUrl ? (
            // Signed, short-lived storage URLs: next/image's optimizer would cache the wrong thing.
            // eslint-disable-next-line @next/next/no-img-element
            <img src={render.thumbnailUrl} alt="" className="size-full object-cover" />
          ) : working_ ? (
            <Loader2 aria-hidden className="size-5 animate-spin text-muted-foreground" />
          ) : (
            <AlertTriangle aria-hidden className="size-5 text-destructive" />
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate text-sm font-medium">{render.title}</h3>
            <StatusBadge status={render.status} />
            {render.outOfDate && <Badge tone="warning">Trimmed since this was cut</Badge>}
          </div>
          <p className="text-xs text-muted-foreground tabular-nums">
            {formatTimecode(render.startMs)} to {formatTimecode(render.endMs)}, {seconds} s
            {render.width && render.height ? `, ${render.width}×${render.height}` : ""}
            {render.sizeBytes ? `, ${formatBytes(render.sizeBytes)}` : ""}
            {render.audioNormalized ? ", volume evened out" : ""}
          </p>
          <p className="text-xs text-muted-foreground" data-testid="render-format">
            {render.format.aspect === "original" ? "Original shape" : render.format.aspect}
            {render.status === "SUCCEEDED" &&
            render.framingUsed &&
            framingLabels[render.framingUsed]
              ? `, ${framingLabels[render.framingUsed]}`
              : ""}
            {render.format.captionPreset
              ? `, ${CAPTION_PRESET_LABELS[render.format.captionPreset]} captions${
                  render.captionCues === null ? "" : ` (${render.captionCues} lines)`
                }`
              : ", no captions"}
          </p>
          {render.fitNote && <p className="text-xs text-muted-foreground">{render.fitNote}</p>}
        </div>
      </div>

      {working_ && (
        <div className="space-y-1" data-testid="render-progress">
          <Progress value={render.progress} label={`Rendering ${render.title}`} />
          <p className="text-xs text-muted-foreground">
            {render.stage ? (stageLabels[render.stage] ?? render.stage) : "Waiting for a worker"}
          </p>
        </div>
      )}
      {render.error && <Alert variant="destructive">{render.error.message}</Alert>}
      {error && <Alert variant="destructive">{error}</Alert>}

      {playing && render.playbackUrl && (
        <video
          src={render.playbackUrl}
          poster={render.thumbnailUrl ?? undefined}
          controls
          autoPlay
          preload="metadata"
          className="max-h-96 w-full rounded-md border bg-black"
        />
      )}

      <div className="flex flex-wrap items-center gap-2">
        {render.playbackUrl && (
          <Button size="sm" variant="outline" onClick={() => setPlaying((on) => !on)}>
            <Play aria-hidden /> {playing ? "Hide player" : "Play"}
          </Button>
        )}
        {render.downloadUrl && (
          <Button asChild size="sm" variant="outline">
            <a href={render.downloadUrl} download>
              <Download aria-hidden /> Download
            </a>
          </Button>
        )}
        {render.status === "FAILED" && (
          <Button size="sm" disabled={working} onClick={() => void act("/retry", "POST")}>
            <RotateCcw aria-hidden /> Try again
          </Button>
        )}
        {!working_ &&
          (confirming ? (
            <>
              <Button
                size="sm"
                variant="danger"
                disabled={working}
                onClick={() => void act("", "DELETE")}
              >
                Delete clip and file
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
                Keep
              </Button>
            </>
          ) : (
            <Button size="sm" variant="ghost" onClick={() => setConfirming(true)}>
              <Trash2 aria-hidden /> Delete
            </Button>
          ))}
        {render.log.length > 0 && (
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={details}
            onClick={() => setDetails((on) => !on)}
          >
            <ChevronDown
              aria-hidden
              className={cn("transition-transform", details && "rotate-180")}
            />
            {details ? "Hide log" : "Processing log"}
          </Button>
        )}
      </div>

      {details && (
        <ol className="space-y-1 rounded-md bg-raised p-3 text-xs" aria-label="Processing log">
          {render.log.map((entry, i) => (
            <li key={i} className="flex gap-3">
              <time className="shrink-0 text-muted-foreground tabular-nums" dateTime={entry.at}>
                {new Date(entry.at).toLocaleTimeString()}
              </time>
              <span
                className={cn(
                  entry.level === "error" && "text-destructive",
                  entry.level === "warning" && "text-primary",
                )}
              >
                {entry.message}
              </span>
            </li>
          ))}
        </ol>
      )}
    </li>
  );
}

function StatusBadge({ status }: { status: RenderView["status"] }) {
  if (status === "SUCCEEDED") return <Badge tone="success">Ready</Badge>;
  if (status === "FAILED") return <Badge tone="danger">Failed</Badge>;
  if (status === "RUNNING") return <Badge tone="warning">Rendering</Badge>;
  return <Badge>Queued</Badge>;
}

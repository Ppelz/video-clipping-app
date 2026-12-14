"use client";

import {
  CAPTION_PRESET_LABELS,
  EXPORT_RESOLUTION_LABELS,
  type CaptionPresetId,
  type ExportSettings,
  type RenderLogEntry,
} from "@clipping/shared";
import {
  AlertTriangle,
  ChevronDown,
  Download,
  History,
  Loader2,
  RotateCcw,
  Settings2,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Badge, EmptyState, Progress, Skeleton } from "@/components/ui/feedback";
import { apiFetch } from "@/lib/api-client";
import { formatBytes, formatTimecode } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { ExportView } from "@/server/exports/service";
import { useExports } from "./exports-context";

type List = { queueReachable: boolean; exports: ExportView[]; nextCursor: string | null };

const POLL_MS = 2000;
const stageLabels: Record<string, string> = {
  preparing: "Reading the video",
  rendering: "Cutting and encoding",
  joining: "Joining the clips",
  checking: "Checking the result",
  storing: "Saving to storage",
  retrying: "A step failed. Trying again shortly",
};
const statusTone = { SUCCEEDED: "success", FAILED: "danger" } as const;
const statusLabel: Record<string, string> = {
  PENDING: "Waiting",
  RUNNING: "Exporting",
  SUCCEEDED: "Ready",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
};

export function describeSettings(settings: ExportSettings | null): string {
  if (!settings) return "";
  const captions =
    settings.captions === "none"
      ? "no captions"
      : settings.captions === "clip"
        ? "each clip's captions"
        : `${CAPTION_PRESET_LABELS[settings.captions as CaptionPresetId]} captions`;
  return [
    settings.mode === "combined" ? "Combined" : "Single clip file",
    settings.aspect,
    EXPORT_RESOLUTION_LABELS[settings.resolution],
    captions,
    settings.normalizeAudio ? "volume evened out" : "",
  ]
    .filter(Boolean)
    .join(", ");
}

function timeLeft(seconds: number): string {
  if (seconds < 90) return `about ${seconds} s left`;
  return `about ${Math.round(seconds / 60)} min left`;
}

export function ExportHistory({ projectId }: { projectId: string }) {
  const { revision } = useExports();
  const [list, setList] = useState<List>();
  const [loadError, setLoadError] = useState<string>();
  const [loadingMore, setLoadingMore] = useState(false);
  const url = `/api/projects/${projectId}/exports`;

  const load = useCallback(async () => {
    try {
      setList(await apiFetch<List>(url));
      setLoadError(undefined);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Could not load the exports.");
    }
  }, [url]);

  useEffect(() => {
    // Fetching when the page opens and whenever something is queued is the point of this effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load, revision]);

  const active = list?.exports.some((e) => e.status === "PENDING" || e.status === "RUNNING");
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, load]);

  async function more() {
    if (!list?.nextCursor) return;
    setLoadingMore(true);
    try {
      const next = await apiFetch<List>(`${url}?cursor=${list.nextCursor}`);
      setList({
        ...next,
        exports: [
          ...list.exports,
          ...next.exports.filter((n) => !list.exports.some((e) => e.id === n.id)),
        ],
      });
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Could not load more exports.");
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <>
      <div className="space-y-3 p-4 empty:hidden">
        {loadError && <Alert variant="destructive">{loadError}</Alert>}
        {list && !list.queueReachable && (
          <Alert>The job queue can&apos;t be reached, so progress may be out of date.</Alert>
        )}
      </div>
      {!list ? (
        <div className="space-y-2 p-4" aria-busy="true" aria-label="Loading exports">
          <Skeleton className="h-16" />
        </div>
      ) : list.exports.length === 0 ? (
        <EmptyState
          icon={History}
          title="No exports yet"
          description="Choose your settings and press Export. Finished videos appear here, ready to download."
        />
      ) : (
        <>
          <ul className="divide-y border-t" aria-label="Exports">
            {list.exports.map((item) => (
              <ExportItem key={item.id} item={item} projectId={projectId} onChanged={load} />
            ))}
          </ul>
          {list.nextCursor && (
            <div className="border-t p-3 text-center">
              <Button
                variant="outline"
                size="sm"
                disabled={loadingMore}
                onClick={() => void more()}
              >
                {loadingMore ? <Loader2 aria-hidden className="animate-spin" /> : null}
                Show older exports
              </Button>
            </div>
          )}
        </>
      )}
    </>
  );
}

function ExportItem({
  item,
  projectId,
  onChanged,
}: {
  item: ExportView;
  projectId: string;
  onChanged: () => Promise<void>;
}) {
  const { setSettings } = useExports();
  const [details, setDetails] = useState(false);
  const [log, setLog] = useState<RenderLogEntry[]>();
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();
  const url = `/api/projects/${projectId}/exports/${item.id}`;
  const running = item.status === "PENDING" || item.status === "RUNNING";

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

  async function toggleLog() {
    const next = !details;
    setDetails(next);
    if (next && !log) {
      try {
        setLog((await apiFetch<ExportView>(url)).log);
      } catch (e) {
        setError(e instanceof Error ? e.message : "The log could not be loaded.");
      }
    }
  }

  const stage = item.stage ? (stageLabels[item.stage] ?? item.stage) : "Waiting for a worker";
  const clipPart =
    item.stage === "rendering" && item.segment && item.segments && item.segments > 1
      ? ` (clip ${item.segment} of ${item.segments})`
      : "";
  const total = item.clips.reduce((sum, c) => sum + c.endMs - c.startMs, 0);
  return (
    <li
      className="space-y-3 px-4 py-4"
      data-testid="export"
      data-export-id={item.id}
      data-status={item.status}
    >
      <div className="flex items-start gap-3">
        <div className="flex h-14 w-24 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-raised">
          {item.thumbnailUrl ? (
            // Signed, short-lived storage URLs: next/image's optimizer would cache the wrong thing.
            // eslint-disable-next-line @next/next/no-img-element
            <img src={item.thumbnailUrl} alt="" className="size-full object-cover" />
          ) : running ? (
            <Loader2 aria-hidden className="size-5 animate-spin text-muted-foreground" />
          ) : (
            <AlertTriangle aria-hidden className="size-5 text-muted-foreground" />
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate text-sm font-medium">{item.title}</h3>
            <Badge tone={statusTone[item.status as keyof typeof statusTone] ?? "neutral"}>
              {statusLabel[item.status] ?? item.status}
            </Badge>
            {item.expired && <Badge tone="warning">File removed</Badge>}
          </div>
          <p className="text-xs text-muted-foreground" data-testid="export-settings">
            {describeSettings(item.settings)}
          </p>
          <p className="text-xs text-muted-foreground tabular-nums" data-testid="export-facts">
            {item.clips.length} clip{item.clips.length === 1 ? "" : "s"}, {formatTimecode(total)}
            {item.width && item.height ? `, ${item.width}×${item.height}` : ""}
            {item.sizeBytes ? `, ${formatBytes(item.sizeBytes)}` : ""}
            {item.audioNormalized ? ", volume evened out" : ""}
          </p>
          <p className="text-xs text-muted-foreground">
            Started {new Date(item.createdAt).toLocaleString()}
            {item.status === "SUCCEEDED" && item.expiresAt && !item.expired
              ? `. Kept until ${new Date(item.expiresAt).toLocaleDateString()}`
              : ""}
            {item.downloadCount > 0
              ? `. Downloaded ${item.downloadCount} time${item.downloadCount === 1 ? "" : "s"}`
              : ""}
          </p>
        </div>
      </div>

      {running && (
        <div className="space-y-1" data-testid="export-progress">
          <Progress value={item.progress} label={`Exporting ${item.title}`} />
          <p className="text-xs text-muted-foreground">
            {item.progress}%, {stage}
            {clipPart}
            {item.etaSeconds ? `, ${timeLeft(item.etaSeconds)}` : ""}
          </p>
        </div>
      )}
      {item.error && <Alert variant="destructive">{item.error.message}</Alert>}
      {item.expired && (
        <Alert>
          This file was removed after its retention period. The settings are kept, so you can make
          it again.
        </Alert>
      )}
      {error && <Alert variant="destructive">{error}</Alert>}

      <div className="flex flex-wrap items-center gap-2">
        {item.downloadUrl && (
          <Button asChild size="sm">
            <a href={item.downloadUrl} download>
              <Download aria-hidden /> Download
            </a>
          </Button>
        )}
        {item.status === "FAILED" && (
          <Button size="sm" disabled={working} onClick={() => void act("/retry", "POST")}>
            <RotateCcw aria-hidden /> Try again
          </Button>
        )}
        {(item.expired || item.status === "FAILED") && item.settings && (
          <Button size="sm" variant="outline" onClick={() => setSettings(item.settings!)}>
            <Settings2 aria-hidden /> Use these settings
          </Button>
        )}
        {!running &&
          (confirming ? (
            <>
              <Button
                size="sm"
                variant="danger"
                disabled={working}
                onClick={() => void act("", "DELETE")}
              >
                Delete export and file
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
        {item.hasLog && (
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={details}
            onClick={() => void toggleLog()}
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
          {(log ?? []).map((entry, i) => (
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
          {!log && <li className="text-muted-foreground">Loading…</li>}
        </ol>
      )}
    </li>
  );
}

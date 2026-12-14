"use client";

import type { AnalysisNotice } from "@clipping/shared";
import {
  Check,
  ChevronDown,
  CircleAlert,
  Layers,
  Loader2,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Badge, EmptyState, Progress, Skeleton } from "@/components/ui/feedback";
import { Input } from "@/components/ui/input";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { RenderSuggestionButton } from "@/components/renders/render-button";
import { apiFetch } from "@/lib/api-client";
import { formatTimecode } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { AnalysisView } from "@/server/analysis/service";
import { criteria, noticeText, stageLabels } from "./labels";

type Clip = NonNullable<AnalysisView["result"]>["clips"][number];
const POLL_MS = 3000;

export function AnalysisPanel({ projectId, ready }: { projectId: string; ready: boolean }) {
  const [view, setView] = useState<AnalysisView>();
  const [loadError, setLoadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [starting, setStarting] = useState(false);
  const [fresh, setFresh] = useState(false);
  const [limits, setLimits] = useState<{ min?: string; max?: string; count?: string }>({});
  const url = `/api/projects/${projectId}/analysis`;
  const router = useRouter();

  const load = useCallback(async () => {
    try {
      setView(await apiFetch<AnalysisView>(url));
      setLoadError(undefined);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "Could not load the analysis.");
    }
  }, [url]);

  useEffect(() => {
    // Fetching on mount is the point of this effect.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    if (!ready) return;
    // Analysis starts on its own shortly after the video becomes ready, so look again a
    // couple of times instead of showing "no suggestions yet" until the page is reloaded.
    const timers = [2000, 5000].map((delay) => setTimeout(() => void load(), delay));
    return () => timers.forEach(clearTimeout);
  }, [load, ready]);

  const status = view?.latest?.status;
  const active = status === "PENDING" || status === "RUNNING";
  // The page's step list and transcript are server-rendered, so refresh them when a run ends.
  const wasActive = useRef(false);
  useEffect(() => {
    if (wasActive.current && !active) router.refresh();
    wasActive.current = active;
  }, [active, router]);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [active, load]);

  async function start() {
    setStarting(true);
    setActionError(undefined);
    const number = (text?: string) => (text?.trim() ? Number(text) : undefined);
    try {
      await apiFetch(url, {
        method: "POST",
        body: {
          fresh: fresh || undefined,
          minClipSeconds: number(limits.min),
          maxClipSeconds: number(limits.max),
          maxClips: number(limits.count),
        },
      });
      await load();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "The analysis could not start.");
      await load();
    } finally {
      setStarting(false);
    }
  }

  if (!ready) {
    return (
      <Panel>
        <PanelHeader title="Clip suggestions" />
        <EmptyState
          icon={Sparkles}
          title="Waiting for the video"
          description="Suggestions are made once the video has been read."
        />
      </Panel>
    );
  }
  if (!view) {
    return (
      <Panel>
        <PanelHeader title="Clip suggestions" />
        {loadError ? (
          <div className="space-y-3 p-4">
            <Alert variant="destructive">{loadError}</Alert>
            <Button size="sm" variant="outline" onClick={() => void load()}>
              <RotateCcw aria-hidden /> Try again
            </Button>
          </div>
        ) : (
          <div className="space-y-2 p-4" aria-busy="true" aria-label="Loading suggestions">
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-20" />
          </div>
        )}
      </Panel>
    );
  }

  const configured = view.capabilities
    ? Boolean(view.capabilities.transcription && view.capabilities.llm)
    : null;
  const result = view.result;
  const stage = view.latest?.stage ? (stageLabels[view.latest.stage] ?? view.latest.stage) : null;

  return (
    <Panel>
      <PanelHeader
        title="Clip suggestions"
        description={
          result
            ? `${result.clips.length} ranked by an AI estimate of how well they could hold attention`
            : "Moments found by transcribing the video and reading it"
        }
        action={
          !active &&
          configured && (
            <Button size="sm" disabled={starting} onClick={() => void start()}>
              {starting ? (
                <Loader2 aria-hidden className="animate-spin" />
              ) : result || status === "FAILED" ? (
                <RotateCcw aria-hidden />
              ) : (
                <Sparkles aria-hidden />
              )}
              {starting
                ? "Starting…"
                : result || status === "FAILED"
                  ? "Analyze again"
                  : "Find clips"}
            </Button>
          )
        }
      />

      <div className="space-y-3 p-4 empty:hidden">
        {loadError && <Alert variant="destructive">{loadError}</Alert>}
        {actionError && <Alert variant="destructive">{actionError}</Alert>}
        {!view.queueReachable && (
          <Alert>The job queue can&apos;t be reached, so progress may be out of date.</Alert>
        )}
        {configured === false && (
          <Alert>
            AI analysis isn&apos;t set up on this server. It needs a transcription service and a
            language model. See docs/analysis.md.
          </Alert>
        )}
        {view.capabilities === null && !active && (
          <Alert>
            The video processor can&apos;t be reached, so analysis can&apos;t start now.
          </Alert>
        )}
        {active && view.latest && (
          <div className="space-y-2" data-testid="analysis-progress">
            <div className="flex items-center justify-between text-sm">
              <span className="flex items-center gap-2">
                <Loader2 aria-hidden className="size-4 animate-spin text-primary" />
                {stage ?? (status === "PENDING" ? "Waiting to start" : "Starting")}
              </span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {Math.round(view.latest.progress ?? 0)}%
              </span>
            </div>
            <Progress value={view.latest.progress ?? 0} label="Analysis progress" />
            <p className="text-xs text-muted-foreground">
              You can leave this page. The analysis carries on.
            </p>
          </div>
        )}
        {status === "FAILED" && (
          <Alert variant="destructive">
            {view.latest?.errorMessage ?? "The analysis failed."}
            {result ? " The earlier suggestions below are still available." : ""}
          </Alert>
        )}
        {!active && configured && (
          <details className="group text-sm">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-muted-foreground hover:text-foreground">
              <ChevronDown
                aria-hidden
                className="size-4 transition-transform group-open:rotate-180"
              />
              Settings for this run
            </summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              {(
                [
                  ["min", "Shortest clip (seconds)", view.defaults.minClipSeconds],
                  ["max", "Longest clip (seconds)", view.defaults.maxClipSeconds],
                  ["count", "Most clips", view.defaults.maxClips],
                ] as const
              ).map(([key, label, fallback]) => (
                <label key={key} className="space-y-1 text-xs text-muted-foreground">
                  {label}
                  <Input
                    inputMode="numeric"
                    type="number"
                    min={1}
                    placeholder={String(fallback)}
                    value={limits[key] ?? ""}
                    onChange={(e) => setLimits({ ...limits, [key]: e.target.value })}
                  />
                </label>
              ))}
              <label className="flex items-start gap-2 text-xs text-muted-foreground sm:col-span-3">
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 accent-primary"
                  checked={fresh}
                  onChange={(e) => setFresh(e.target.checked)}
                />
                <span>
                  Ask the language models again. Without this, an identical rerun reuses earlier
                  answers and costs nothing.
                </span>
              </label>
            </div>
          </details>
        )}
        {result?.notice && <Alert>{noticeText[result.notice as AnalysisNotice]}</Alert>}
        {result?.visionFailed && (
          <Alert>
            The frames could not be analyzed, so these suggestions use the transcript only.
          </Alert>
        )}
      </div>

      {result && result.clips.length > 0 ? (
        <ol className="divide-y border-t" aria-label="Suggested clips, best first">
          {result.clips.map((clip) => (
            <Suggestion
              key={clip.id}
              projectId={projectId}
              clip={clip}
              onAdded={() => {
                void load();
                router.refresh();
              }}
            />
          ))}
        </ol>
      ) : (
        !active &&
        !result?.notice &&
        status !== "FAILED" && (
          <EmptyState
            icon={Sparkles}
            title={result ? "No suggestions" : "No suggestions yet"}
            description={
              configured
                ? "Find clips to transcribe the video and pick its strongest moments."
                : "Create clips by hand in the editor, or set up AI analysis."
            }
            className="border-t"
          />
        )
      )}

      {(view.cost.calls > 0 || result) && (
        <footer className="space-y-0.5 border-t px-4 py-2.5 text-xs text-muted-foreground">
          {result && (
            <p>
              {result.language ? `Language: ${result.language}. ` : ""}
              Models: {result.transcriptionModel ?? "none"} for speech, {result.model ?? "none"} for
              moments{result.visionUsed ? ", with frame analysis" : ""}.
            </p>
          )}
          <p className="tabular-nums" data-testid="analysis-cost">
            AI use on this project: {view.cost.calls} {view.cost.calls === 1 ? "call" : "calls"},{" "}
            {view.cost.unpriced === view.cost.calls && view.cost.calls > 0
              ? "cost unknown (no prices configured)"
              : `$${view.cost.usd.toFixed(4)}${view.cost.unpriced ? ` plus ${view.cost.unpriced} unpriced` : ""}`}
            .
          </p>
        </footer>
      )}
    </Panel>
  );
}

function Suggestion({
  projectId,
  clip,
  onAdded,
}: {
  projectId: string;
  clip: Clip;
  onAdded: () => void;
}) {
  const [previewing, setPreviewing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState(false);
  const video = useRef<HTMLVideoElement>(null);

  async function add() {
    setAdding(true);
    setError(undefined);
    try {
      await apiFetch(`/api/projects/${projectId}/analysis/suggestions/${clip.id}`, {
        method: "POST",
      });
      onAdded();
    } catch (e) {
      setError(e instanceof Error ? e.message : "The clip could not be added.");
    } finally {
      setAdding(false);
    }
  }

  const seconds = (clip.endMs - clip.startMs) / 1000;
  return (
    <li className="space-y-3 px-4 py-4" data-testid="suggestion">
      <div className="flex items-start gap-3">
        <div
          className="flex size-11 shrink-0 flex-col items-center justify-center rounded-md border"
          title="AI estimate out of 100. Not a prediction of views."
        >
          <span className="text-base leading-none font-semibold tabular-nums">
            {clip.score === null ? "n/a" : Math.round(clip.score)}
          </span>
          <span className="text-[10px] text-muted-foreground">of 100</span>
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-medium">
            <span className="text-muted-foreground tabular-nums">#{clip.rank}</span> {clip.title}
          </h3>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
            {clip.category && <Badge>{clip.category}</Badge>}
            <span>
              {formatTimecode(clip.startMs)} to {formatTimecode(clip.endMs)}, {seconds.toFixed(1)} s
            </span>
            {clip.overlapsRank !== null && (
              <Badge tone="warning">
                <Layers aria-hidden className="size-3" /> Overlaps #{clip.overlapsRank}
              </Badge>
            )}
          </p>
        </div>
        <Button
          size="sm"
          variant={clip.added ? "outline" : "default"}
          disabled={adding || clip.added}
          onClick={() => void add()}
          aria-label={
            clip.added ? `${clip.title} is in your clips` : `Add ${clip.title} to my clips`
          }
        >
          {clip.added ? <Check aria-hidden /> : <Plus aria-hidden />}
          {clip.added ? "Added" : adding ? "Adding…" : "Add to my clips"}
        </Button>
      </div>

      {clip.hook && (
        <p className="text-sm">
          <span className="text-muted-foreground">Hook: </span>
          {clip.hook}
        </p>
      )}
      {clip.reason && <p className="text-sm text-muted-foreground">{clip.reason}</p>}
      {clip.openingText && (
        <p className="text-sm">
          <span className="text-muted-foreground">Opening caption: </span>
          <q>{clip.openingText}</q>
        </p>
      )}
      {clip.contextNote && (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          {clip.contextNote}
        </p>
      )}
      {error && <Alert variant="destructive">{error}</Alert>}

      {previewing ? (
        <video
          ref={video}
          // The fragment starts and stops playback at the clip's own times.
          src={`/api/projects/${projectId}/video#t=${(clip.startMs / 1000).toFixed(2)},${(clip.endMs / 1000).toFixed(2)}`}
          controls
          autoPlay
          preload="metadata"
          className="aspect-video w-full rounded-md border bg-black"
        />
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={() => setPreviewing((on) => !on)}>
          <Play aria-hidden /> {previewing ? "Hide preview" : "Preview"}
        </Button>
        <RenderSuggestionButton suggestionId={clip.id} title={clip.title} />
        <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen((on) => !on)}>
          <ChevronDown aria-hidden className={cn("transition-transform", open && "rotate-180")} />
          {open ? "Hide details" : "Score and transcript"}
        </Button>
      </div>

      {open && (
        <div className="space-y-3 rounded-md bg-raised p-3">
          {clip.scores && (
            <dl className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-xs sm:grid-cols-4">
              {criteria.map(([key, label]) => (
                <div key={key}>
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="tabular-nums">
                    {clip.scores?.[key] === null || clip.scores?.[key] === undefined
                      ? "Not rated"
                      : `${clip.scores[key]} / 10`}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {clip.transcript && <p className="text-sm leading-relaxed">{clip.transcript}</p>}
        </div>
      )}
    </li>
  );
}

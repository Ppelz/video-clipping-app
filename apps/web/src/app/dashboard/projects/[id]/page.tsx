import { Check, Circle, Link2, Loader2, Minus, Scissors, Upload, X } from "lucide-react";
import Link from "next/link";
import { AnalysisPanel } from "@/components/analysis/analysis-panel";
import { RendersProvider } from "@/components/renders/renders-context";
import { RendersPanel } from "@/components/renders/renders-panel";
import { TranscriptPanel } from "@/components/analysis/transcript-panel";
import { PageHeader } from "@/components/layout/page-header";
import { ClipSelection } from "@/components/projects/clip-selection";
import { AutoRefresh, DeleteProject, RetryProcessing } from "@/components/projects/project-actions";
import { StatusBadge } from "@/components/projects/project-bits";
import { SourceVideo } from "@/components/projects/source-video";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/feedback";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { formatBytes, formatDate, formatTimecode } from "@/lib/format";
import { cn } from "@/lib/utils";
import { getCapabilities } from "@/server/analysis/capabilities";
import { getAnalysisSummary } from "@/server/analysis/service";
import { loadProject } from "@/server/projects/page-data";

type StepState = "done" | "active" | "waiting" | "failed" | "unavailable";
const icons = { done: Check, active: Loader2, waiting: Circle, failed: X, unavailable: Minus };
const words = {
  done: "Done",
  active: "In progress",
  waiting: "Waiting",
  failed: "Failed",
  unavailable: "Not set up",
};
const unknownPhase =
  "The job queue or storage can't be reached, so progress is unknown. This page keeps checking.";
const phases = {
  IMPORTING: {
    queued: "Waiting to fetch the video.",
    working: "Downloading the video now.",
    retrying: "The download failed and will be retried shortly.",
    unknown: unknownPhase,
  },
  PROCESSING: {
    queued: "Waiting for the video processor.",
    working: "Reading the video and making preview images.",
    retrying: "A step failed and will be retried shortly.",
    unknown: unknownPhase,
  },
};
/** Trying these again would give the same answer. */
const finalErrors = [
  "invalid_url",
  "unsupported_platform",
  "not_a_video",
  "too_large",
  "invalid_video",
];

export default async function ProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const { project, phase } = await loadProject((await params).id);
  const { id, status } = project;
  const ready = status === "READY";
  const base = `/dashboard/projects/${id}`;
  const stored = Boolean(project.sourcePath);
  const fromLink = project.origin === "URL";
  const pending = status === "IMPORTING" || status === "PROCESSING";
  const running = phase === "working" ? "active" : "waiting";
  const { latest, resultId } = await getAnalysisSummary(project.sourceVideoId);
  const analyzing = latest?.status === "PENDING" || latest?.status === "RUNNING";
  // Without a run, only ask the processor what it supports when someone could start one.
  const aiAvailable =
    !ready || latest || resultId
      ? true
      : await getCapabilities().then((c) => Boolean(c?.transcription && c.llm));
  const earlyStage = !latest?.stage || ["preparing", "transcribing"].includes(latest.stage);
  const aiStep = (late: boolean): StepState =>
    analyzing
      ? (late ? !earlyStage : earlyStage)
        ? "active"
        : late
          ? "waiting"
          : "done"
      : resultId
        ? "done"
        : latest?.status === "FAILED"
          ? "failed"
          : aiAvailable
            ? "waiting"
            : "unavailable";
  const steps: [string, StepState][] = [
    [
      fromLink ? "Import and verify" : "Upload and verify",
      stored
        ? "done"
        : status === "FAILED"
          ? "failed"
          : status === "IMPORTING"
            ? running
            : "waiting",
    ],
    [
      "Read details, make previews",
      ready
        ? "done"
        : status === "FAILED" && stored
          ? "failed"
          : status === "PROCESSING"
            ? running
            : "waiting",
    ],
    ["Transcript", aiStep(false)],
    ["Clip suggestions", aiStep(true)],
  ];
  const audio = project.audioCodec
    ? [
        project.audioCodec,
        project.audioSampleRate ? `${project.audioSampleRate / 1000} kHz` : null,
        project.audioChannels
          ? `${project.audioChannels} ${project.audioChannels === 1 ? "channel" : "channels"}`
          : null,
        project.audioBitRate ? `${Math.round(project.audioBitRate / 1000)} kb/s` : null,
      ]
        .filter(Boolean)
        .join(", ")
    : "No audio track";
  const info: [string, string][] = [
    // Until a link is fetched there is no file to describe.
    ...(stored
      ? ([
          ["File", project.fileName],
          ["Size", formatBytes(Number(project.sizeBytes))],
        ] as [string, string][])
      : []),
    ...(project.sourceUrl
      ? ([["Imported from", new URL(project.sourceUrl).hostname]] as [string, string][])
      : []),
    ["Added", formatDate(project.createdAt)],
    ...(ready
      ? ([
          ["Length", formatTimecode(project.durationMs!)],
          ["Resolution", `${project.width} × ${project.height}`],
          ["Frame rate", project.frameRate ? `${project.frameRate} fps` : "Unknown"],
          ["Aspect ratio", project.aspectRatio ?? "Unknown"],
          ["Video codec", project.videoCodec!],
          [
            "Bit rate",
            project.bitRate ? `${(project.bitRate / 1_000_000).toFixed(1)} Mb/s` : "Unknown",
          ],
          ["Audio", audio],
          ["Audio tracks", String(project.audioStreamCount ?? (project.audioCodec ? 1 : 0))],
        ] as [string, string][])
      : []),
  ];

  return (
    <RendersProvider projectId={id}>
      <AutoRefresh active={pending} />
      <PageHeader
        back={{ href: "/dashboard/projects", label: "Projects" }}
        title={project.title}
        description={<StatusBadge status={status} />}
        actions={
          <>
            <DeleteProject id={id} title={project.title} />
            {ready && (
              <>
                <Button asChild variant="outline" size="sm">
                  <Link href={`${base}/export`}>Export</Link>
                </Button>
                <Button asChild size="sm">
                  <Link href={`${base}/editor`}>
                    <Scissors aria-hidden /> Open editor
                  </Link>
                </Button>
              </>
            )}
          </>
        }
      />

      {status === "FAILED" && (
        <div className="space-y-3">
          <Alert variant="destructive">{project.errorMessage}</Alert>
          {!finalErrors.includes(project.errorCode ?? "") && <RetryProcessing id={id} />}
        </div>
      )}
      {pending && <Alert>{phases[status][phase ?? "queued"]}</Alert>}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 space-y-4">
          {status === "UPLOADING" ? (
            <Panel>
              <EmptyState
                icon={Upload}
                title="The upload didn't finish"
                description="Delete this project and upload the video again. Unfinished uploads are also removed automatically."
                action={
                  <Button asChild size="sm">
                    <Link href="/dashboard/new">Upload again</Link>
                  </Button>
                }
              />
            </Panel>
          ) : stored ? (
            <SourceVideo projectId={id} poster={Boolean(project.thumbnailPath)} />
          ) : (
            <Panel>
              <EmptyState
                icon={Link2}
                title={status === "FAILED" ? "The video wasn't imported" : "Fetching your video"}
                description={
                  status === "FAILED"
                    ? "Nothing was saved from the link."
                    : "You can leave this page. The import carries on."
                }
              />
            </Panel>
          )}

          {project.previewKeys.length > 0 && (
            <Panel>
              <PanelHeader title="Preview images" description="Frames spread across the video." />
              <ul className="grid grid-cols-3 gap-2 p-3 sm:grid-cols-6">
                {project.previewKeys.map((key, index) => (
                  <li key={key} className="aspect-video overflow-hidden rounded border bg-black">
                    {/* Served by an authenticated route, which the image optimiser cannot call. */}
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={`/api/projects/${id}/previews/${index}`}
                      alt={`Frame ${index + 1} of ${project.previewKeys.length}`}
                      className="size-full object-contain"
                      loading="lazy"
                    />
                  </li>
                ))}
              </ul>
            </Panel>
          )}

          <Panel>
            <PanelHeader title="Analysis progress" />
            <ol className="grid gap-px bg-border sm:grid-cols-4">
              {steps.map(([label, state]) => {
                const Icon = icons[state];
                return (
                  <li
                    key={label}
                    className="flex items-center gap-2 bg-surface px-3 py-2.5 sm:block"
                  >
                    <Icon
                      aria-hidden
                      className={cn(
                        "size-4 sm:mb-1.5",
                        state === "done" && "text-success",
                        state === "active" && "animate-spin text-primary",
                        state === "failed" && "text-destructive",
                        (state === "waiting" || state === "unavailable") && "text-muted-foreground",
                      )}
                    />
                    <p className="flex-1 text-sm">{label}</p>
                    <p className="text-xs text-muted-foreground">{words[state]}</p>
                  </li>
                );
              })}
            </ol>
          </Panel>

          <Panel>
            <PanelHeader
              title="Your clips"
              description="Ticked clips are included in export."
              action={
                ready && (
                  <Button asChild variant="outline" size="sm">
                    <Link href={`${base}/editor`}>Edit clips</Link>
                  </Button>
                )
              }
            />
            {project.clips.length ? (
              <ClipSelection clips={project.clips} />
            ) : (
              <EmptyState
                icon={Scissors}
                title="No clips yet"
                description={
                  ready
                    ? "Open the editor to mark your first moment."
                    : "You can add clips once the video is ready."
                }
              />
            )}
          </Panel>

          <RendersPanel
            projectId={id}
            ready={ready}
            clips={project.clips.map((clip) => ({ id: clip.id, selected: clip.selected }))}
          />

          <AnalysisPanel projectId={id} ready={ready} />
        </div>

        <div className="space-y-4">
          <TranscriptPanel projectId={id} version={resultId ?? "none"} />
          <Panel>
            <PanelHeader title="Project information" />
            <dl className="space-y-2 p-4 text-sm">
              {info.map(([label, value]) => (
                <div key={label} className="flex justify-between gap-4">
                  <dt className="shrink-0 text-muted-foreground">{label}</dt>
                  <dd className="min-w-0 text-right break-all tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
          </Panel>
        </div>
      </div>
    </RendersProvider>
  );
}

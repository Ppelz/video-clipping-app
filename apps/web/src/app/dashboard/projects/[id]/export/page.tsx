import { EXPORT_ASPECTS, type ExportSettings } from "@clipping/shared";
import { Download, Scissors } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { ExportHistory } from "@/components/exports/export-history";
import { ExportSettingsForm } from "@/components/exports/export-settings";
import { ExportsProvider } from "@/components/exports/exports-context";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/feedback";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { formatTimecode } from "@/lib/format";
import { getExportOptions } from "@/server/exports/service";
import { loadProject } from "@/server/projects/page-data";

export const metadata: Metadata = { title: "Export" };

export default async function ExportPage({ params }: { params: Promise<{ id: string }> }) {
  const { user, project } = await loadProject((await params).id);
  const base = `/dashboard/projects/${project.id}`;
  if (project.status !== "READY") redirect(base);
  const clips = project.clips.filter((c) => c.selected);
  const total = clips.reduce((sum, c) => sum + c.endMs - c.startMs, 0);
  const options = await getExportOptions(user.id, project.id);

  const firstAspect = EXPORT_ASPECTS.find((a) => a === clips[0]?.aspectRatio);
  const preferred = options.resolutions[project.exportResolution as ExportSettings["resolution"]];
  const initial: ExportSettings = {
    mode: "combined",
    aspect: firstAspect ?? "9:16",
    framing: "clip",
    captions: "clip",
    resolution: preferred?.available
      ? (project.exportResolution as ExportSettings["resolution"])
      : "1080p",
    normalizeAudio: true,
  };

  return (
    <>
      <PageHeader
        back={{ href: base, label: project.title }}
        title="Export"
        actions={
          <Button asChild variant="outline" size="sm">
            <Link href={`${base}/editor`}>Back to editor</Link>
          </Button>
        }
      />
      <ExportsProvider projectId={project.id} initial={initial}>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="space-y-4">
            <Panel>
              <PanelHeader
                title="Clips to export"
                description={
                  clips.length
                    ? `${clips.length} selected, ${formatTimecode(total)} in total`
                    : undefined
                }
              />
              {clips.length ? (
                <ol className="divide-y" aria-label="Clips to export">
                  {clips.map((clip, i) => (
                    <li
                      key={clip.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm"
                    >
                      <span className="min-w-0 truncate">
                        {i + 1}. {clip.title}
                      </span>
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {formatTimecode(clip.startMs)} to {formatTimecode(clip.endMs)}
                      </span>
                    </li>
                  ))}
                </ol>
              ) : (
                <EmptyState
                  icon={Scissors}
                  title="No clips selected"
                  description="Add clips in the editor, or tick them on the project page."
                  action={
                    <Button asChild variant="outline">
                      <Link href={`${base}/editor`}>Open the editor</Link>
                    </Button>
                  }
                />
              )}
            </Panel>
            <Panel>
              <PanelHeader
                title="Exports"
                description="Everything you have exported from this video, newest first."
              />
              <ExportHistory projectId={project.id} />
            </Panel>
          </div>
          <div className="space-y-4">
            <Panel>
              <PanelHeader title="Export settings" />
              <ExportSettingsForm
                projectId={project.id}
                clipCount={clips.length}
                totalMs={total}
                availability={options}
              />
            </Panel>
            <Panel>
              <PanelHeader title="Download now" />
              <div className="space-y-2 p-4">
                <Button asChild variant="outline" className="w-full justify-start">
                  <a href={`/api/projects/${project.id}/video?download`} download>
                    <Download aria-hidden /> Original video
                  </a>
                </Button>
                {clips.length ? (
                  <Button asChild variant="outline" className="w-full justify-start">
                    <a href={`/api/projects/${project.id}/edit-list`} download>
                      <Download aria-hidden /> Edit list (JSON)
                    </a>
                  </Button>
                ) : (
                  <Button variant="outline" className="w-full justify-start" disabled>
                    <Download aria-hidden /> Edit list (JSON)
                  </Button>
                )}
                <p className="text-xs text-muted-foreground">
                  The edit list holds your cut times, order, frames and caption choices.
                </p>
              </div>
            </Panel>
          </div>
        </div>
      </ExportsProvider>
    </>
  );
}

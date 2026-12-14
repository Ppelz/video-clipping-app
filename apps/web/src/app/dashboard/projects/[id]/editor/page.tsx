import type {
  AspectRatio,
  CaptionPosition,
  CaptionSettings,
  CaptionStyle,
  Framing,
} from "@clipping/shared";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ClipEditor } from "@/components/editor/clip-editor";
import { PageHeader } from "@/components/layout/page-header";
import { loadProject } from "@/server/projects/page-data";
import { ensureUserProfile } from "@/server/users";

export const metadata: Metadata = { title: "Clip editor" };

export default async function EditorPage({ params }: { params: Promise<{ id: string }> }) {
  const { user, project } = await loadProject((await params).id);
  if (project.status !== "READY") redirect(`/dashboard/projects/${project.id}`);
  const profile = await ensureUserProfile(user);

  return (
    <>
      <PageHeader
        back={{ href: `/dashboard/projects/${project.id}`, label: project.title }}
        title="Clip editor"
      />
      <ClipEditor
        projectId={project.id}
        durationMs={project.durationMs!}
        initialVersion={project.clipsVersion}
        defaults={{
          aspectRatio: profile.defaultAspectRatio as AspectRatio,
          captionsEnabled: profile.defaultCaptions,
        }}
        source={
          project.width && project.height ? { width: project.width, height: project.height } : null
        }
        initialClips={project.clips.map((c) => ({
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
        }))}
      />
    </>
  );
}

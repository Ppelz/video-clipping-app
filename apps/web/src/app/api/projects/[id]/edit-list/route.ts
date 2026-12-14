import { selectionFormat } from "@clipping/shared";
import { withUser } from "@/server/api";
import { getProject } from "@/server/projects/service";

/** The saved cuts and their format settings as data, for use in other tools. */
export function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withUser(request, async (user) => {
    const project = await getProject(user.id, (await params).id);
    const clips = project.clips
      .filter((clip) => clip.selected)
      .map((clip, index) => ({
        order: index + 1,
        title: clip.title,
        startMs: clip.startMs,
        endMs: clip.endMs,
        aspectRatio: clip.aspectRatio,
        // Aspect ratio, reframing and the complete caption settings, as they will be rendered.
        format: selectionFormat(clip),
      }));
    return new Response(
      JSON.stringify(
        { source: project.fileName, resolution: project.exportResolution, clips },
        null,
        2,
      ),
      {
        headers: {
          "Content-Type": "application/json",
          "Content-Disposition": 'attachment; filename="edit-list.json"',
          "Cache-Control": "private, no-store",
        },
      },
    );
  });
}

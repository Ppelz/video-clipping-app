import { withUser } from "@/server/api";
import { notFound } from "@/server/errors";
import { redirectToMedia } from "@/server/media-redirect";
import { getProject } from "@/server/projects/service";

export function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withUser(request, async (user) => {
    const project = await getProject(user.id, (await params).id);
    if (!project.sourcePath) throw notFound();
    const download = new URL(request.url).searchParams.has("download");
    return redirectToMedia(project.sourcePath, download ? project.fileName : undefined);
  });
}

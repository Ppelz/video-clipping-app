import { withUser } from "@/server/api";
import { notFound } from "@/server/errors";
import { redirectToMedia } from "@/server/media-redirect";
import { getProject } from "@/server/projects/service";

export function GET(request: Request, { params }: { params: Promise<{ id: string; n: string }> }) {
  return withUser(request, async (user) => {
    const { id, n } = await params;
    const project = await getProject(user.id, id);
    // Only a plain index of this project's own list; anything else is not found.
    const key = /^\d{1,2}$/.test(n) ? project.previewKeys[Number(n)] : undefined;
    if (!key) throw notFound();
    return redirectToMedia(key);
  });
}

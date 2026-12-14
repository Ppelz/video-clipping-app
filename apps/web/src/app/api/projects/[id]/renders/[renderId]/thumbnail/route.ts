import { withUser } from "@/server/api";
import { getRenderFile } from "@/server/clips/service";
import { redirectToMedia } from "@/server/media-redirect";

/** Sends the signed-in owner to a short-lived storage URL, once the clip has passed its checks. */
export function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; renderId: string }> },
) {
  return withUser(request, async (user) => {
    const { id, renderId } = await params;
    const file = await getRenderFile(user.id, id, renderId, "thumbnail");
    const download = new URL(request.url).searchParams.has("download");
    return redirectToMedia(file.key, download ? file.downloadName : undefined);
  });
}

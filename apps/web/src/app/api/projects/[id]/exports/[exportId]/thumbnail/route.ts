import { withUser } from "@/server/api";
import { getExportFile } from "@/server/exports/service";
import { redirectToMedia } from "@/server/media-redirect";

export function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; exportId: string }> },
) {
  return withUser(request, async (user) => {
    const { id, exportId } = await params;
    const file = await getExportFile(user.id, id, exportId, "thumbnail");
    return redirectToMedia(file.key, undefined, file.expiresInSeconds);
  });
}

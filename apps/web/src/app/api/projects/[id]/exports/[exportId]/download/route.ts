import { NextResponse } from "next/server";
import { withUser } from "@/server/api";
import { getExportFile } from "@/server/exports/service";
import { redirectToMedia } from "@/server/media-redirect";
import { signViewUrl } from "@/server/storage";

/**
 * Checks that the signed-in person owns the export, then sends them to a storage URL that expires
 * (EXPORT_DOWNLOAD_URL_SECONDS). `?format=json` returns that URL and its expiry instead.
 */
export function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; exportId: string }> },
) {
  return withUser(request, async (user) => {
    const { id, exportId } = await params;
    const file = await getExportFile(user.id, id, exportId, "video");
    if (new URL(request.url).searchParams.get("format") === "json") {
      const url = await signViewUrl(file.key, file.downloadName, file.expiresInSeconds);
      return NextResponse.json(
        {
          url,
          fileName: file.downloadName,
          expiresInSeconds: file.expiresInSeconds,
          expiresAt: new Date(Date.now() + file.expiresInSeconds * 1000).toISOString(),
        },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }
    return redirectToMedia(file.key, file.downloadName, file.expiresInSeconds);
  });
}

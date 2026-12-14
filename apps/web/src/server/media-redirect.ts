import "server-only";
import { signViewUrl } from "./storage";

/** Sends an authorised viewer to a temporary storage URL. Check ownership first. */
export async function redirectToMedia(
  key: string,
  downloadName?: string,
  expiresInSeconds?: number,
): Promise<Response> {
  return new Response(null, {
    status: 302,
    headers: {
      Location: await signViewUrl(key, downloadName, expiresInSeconds),
      "Cache-Control": "private, no-store",
    },
  });
}

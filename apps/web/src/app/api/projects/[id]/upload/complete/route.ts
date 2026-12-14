import { withUser } from "@/server/api";
import { completeUpload } from "@/server/projects/uploads";

/** Succeeds only after the stored file has been checked. */
export function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withUser(request, async (user) => {
    await completeUpload(user.id, (await params).id);
    return new Response(null, { status: 204 });
  });
}

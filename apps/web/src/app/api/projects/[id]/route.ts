import { withUser } from "@/server/api";
import { discardProject } from "@/server/projects/service";

/** Used by a cancelled upload. A project that already has its video can be restored. */
export function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withUser(request, async (user) => {
    await discardProject(user.id, (await params).id);
    return new Response(null, { status: 204 });
  });
}

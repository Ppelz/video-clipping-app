import { withUser } from "@/server/api";
import { retryRender } from "@/server/clips/service";

export function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; renderId: string }> },
) {
  return withUser(request, async (user) => {
    const { id, renderId } = await params;
    await retryRender(user.id, id, renderId);
    return new Response(null, { status: 202 });
  });
}

import { withUser } from "@/server/api";
import { retryExport } from "@/server/exports/service";

export function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; exportId: string }> },
) {
  return withUser(request, async (user) => {
    const { id, exportId } = await params;
    await retryExport(user.id, id, exportId);
    return new Response(null, { status: 202 });
  });
}

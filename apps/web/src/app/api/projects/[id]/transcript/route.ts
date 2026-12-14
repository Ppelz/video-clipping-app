import { NextResponse } from "next/server";
import { z } from "zod";
import { withUser } from "@/server/api";
import { AppError } from "@/server/errors";
import { listTranscriptSegments } from "@/server/projects/results";

export function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withUser(request, async (user) => {
    const query = z
      .object({ cursor: z.uuid().optional() })
      .safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!query.success) throw new AppError("invalid_request", "Invalid cursor.", 400);
    const page = await listTranscriptSegments(user.id, (await params).id, {
      cursor: query.data.cursor,
      limit: 50,
    });
    return NextResponse.json({
      items: page.items.map(({ id, startMs, text, speaker }) => ({ id, startMs, text, speaker })),
      nextCursor: page.nextCursor,
    });
  });
}

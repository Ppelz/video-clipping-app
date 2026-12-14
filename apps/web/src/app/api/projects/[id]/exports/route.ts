import { NextResponse } from "next/server";
import { readJson, withUser } from "@/server/api";
import { createExports, listExports } from "@/server/exports/service";

type Context = { params: Promise<{ id: string }> };

/** The project's export history, newest first, a page at a time. */
export function GET(request: Request, { params }: Context) {
  return withUser(request, async (user) => {
    const search = new URL(request.url).searchParams;
    const limit = search.get("limit");
    return NextResponse.json(
      await listExports(user.id, (await params).id, {
        cursor: search.get("cursor") ?? undefined,
        limit: limit ? Number(limit) : undefined,
      }),
      { headers: { "Cache-Control": "private, no-store" } },
    );
  });
}

/** Validates the request and queues one export (combined) or one per clip (separate). */
export function POST(request: Request, { params }: Context) {
  return withUser(request, async (user) =>
    NextResponse.json(await createExports(user.id, (await params).id, await readJson(request)), {
      status: 202,
    }),
  );
}

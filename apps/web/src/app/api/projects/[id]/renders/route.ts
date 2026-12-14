import { NextResponse } from "next/server";
import { readJson, withUser } from "@/server/api";
import { createRenders, listRenders } from "@/server/clips/service";

type Context = { params: Promise<{ id: string }> };

/** Every rendered clip of the project, with status, progress and playback URLs. */
export function GET(request: Request, { params }: Context) {
  return withUser(request, async (user) =>
    NextResponse.json(await listRenders(user.id, (await params).id), {
      headers: { "Cache-Control": "private, no-store" },
    }),
  );
}

/** Queues the chosen suggestions and clips to be cut. Identical requests reuse earlier work. */
export function POST(request: Request, { params }: Context) {
  return withUser(request, async (user) =>
    NextResponse.json(await createRenders(user.id, (await params).id, await readJson(request)), {
      status: 202,
    }),
  );
}

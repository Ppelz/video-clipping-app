import { NextResponse } from "next/server";
import { withUser } from "@/server/api";
import { deleteRender, getRender } from "@/server/clips/service";

type Context = { params: Promise<{ id: string; renderId: string }> };

export function GET(request: Request, { params }: Context) {
  return withUser(request, async (user) => {
    const { id, renderId } = await params;
    return NextResponse.json(await getRender(user.id, id, renderId), {
      headers: { "Cache-Control": "private, no-store" },
    });
  });
}

export function DELETE(request: Request, { params }: Context) {
  return withUser(request, async (user) => {
    const { id, renderId } = await params;
    await deleteRender(user.id, id, renderId);
    return new Response(null, { status: 204 });
  });
}

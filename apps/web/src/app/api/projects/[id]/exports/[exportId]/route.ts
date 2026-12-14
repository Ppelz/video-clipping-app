import { NextResponse } from "next/server";
import { withUser } from "@/server/api";
import { deleteExport, getExport } from "@/server/exports/service";

type Context = { params: Promise<{ id: string; exportId: string }> };

export function GET(request: Request, { params }: Context) {
  return withUser(request, async (user) => {
    const { id, exportId } = await params;
    return NextResponse.json(await getExport(user.id, id, exportId), {
      headers: { "Cache-Control": "private, no-store" },
    });
  });
}

export function DELETE(request: Request, { params }: Context) {
  return withUser(request, async (user) => {
    const { id, exportId } = await params;
    await deleteExport(user.id, id, exportId);
    return new Response(null, { status: 204 });
  });
}

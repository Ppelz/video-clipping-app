import { NextResponse } from "next/server";
import { withUser } from "@/server/api";
import { getUploadState } from "@/server/projects/uploads";

/** Which parts storage already has, so a retry only sends the rest. */
export function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withUser(request, async (user) =>
    NextResponse.json(await getUploadState(user.id, (await params).id)),
  );
}

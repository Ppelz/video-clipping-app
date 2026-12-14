import { NextResponse } from "next/server";
import { readJson, withUser } from "@/server/api";
import { signUploadParts } from "@/server/projects/uploads";

export function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return withUser(request, async (user) =>
    NextResponse.json(await signUploadParts(user.id, (await params).id, await readJson(request))),
  );
}

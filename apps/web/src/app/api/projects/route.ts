import { NextResponse } from "next/server";
import { readJson, withUser } from "@/server/api";
import { startUpload } from "@/server/projects/uploads";

/** Starts a file upload. The bytes then go straight to storage with signed URLs. */
export function POST(request: Request) {
  return withUser(request, async (user) =>
    NextResponse.json(await startUpload(user.id, await readJson(request)), { status: 201 }),
  );
}

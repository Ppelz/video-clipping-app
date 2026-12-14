import { NextResponse } from "next/server";
import { readJson, withUser } from "@/server/api";
import { importFromUrl } from "@/server/projects/imports";

export function POST(request: Request) {
  return withUser(request, async (user) =>
    NextResponse.json(await importFromUrl(user.id, await readJson(request)), { status: 202 }),
  );
}

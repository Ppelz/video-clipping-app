import { NextResponse } from "next/server";
import { getAnalysis, startAnalysis } from "@/server/analysis/service";
import { readJson, withUser } from "@/server/api";

type Context = { params: Promise<{ id: string }> };

/** Progress of the latest run and the ranked suggestions of the latest successful one. */
export function GET(request: Request, { params }: Context) {
  return withUser(request, async (user) =>
    NextResponse.json(await getAnalysis(user.id, (await params).id), {
      headers: { "Cache-Control": "private, no-store" },
    }),
  );
}

/** Starts (or reruns) the analysis as a background job. */
export function POST(request: Request, { params }: Context) {
  return withUser(request, async (user) =>
    NextResponse.json(await startAnalysis(user.id, (await params).id, await readJson(request)), {
      status: 202,
    }),
  );
}

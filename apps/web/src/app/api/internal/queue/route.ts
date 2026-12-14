import { NextResponse } from "next/server";
import { getEnv } from "@/server/env";
import { getQueueReport, hasBearer } from "@/server/ops";
import { RULES, limitPublic } from "@/server/rate-limit";

export const dynamic = "force-dynamic";

/**
 * Queue depth, failures and live processors for monitoring. Needs `Authorization: Bearer
 * $OPS_TOKEN`. Answers 404 when OPS_TOKEN is not set, so the route does not advertise itself.
 */
export async function GET(request: Request) {
  const { OPS_TOKEN } = getEnv();
  if (!OPS_TOKEN) return new Response("Not found.", { status: 404 });
  const limited = await limitPublic(request, RULES.health);
  if (limited) return limited;
  if (!hasBearer(request, OPS_TOKEN)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const report = await getQueueReport();
    return NextResponse.json(report, {
      status: report.status === "ok" ? 200 : 503,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    console.error("[ops] Could not read the queue:", error);
    return NextResponse.json({ error: "queue_unavailable" }, { status: 503 });
  }
}

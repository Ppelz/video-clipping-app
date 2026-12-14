import { NextResponse } from "next/server";
import { getReadiness } from "@/server/health";
import { RULES, limitPublic } from "@/server/rate-limit";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const limited = await limitPublic(request, RULES.health);
  if (limited) return limited;
  const report = await getReadiness();
  return NextResponse.json(report, {
    status: report.status === "ok" ? 200 : 503,
    headers: { "Cache-Control": "no-store" },
  });
}

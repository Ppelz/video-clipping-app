import { NextResponse } from "next/server";
import { getEnv } from "@/server/env";
import { runMaintenance } from "@/server/maintenance";
import { hasBearer } from "@/server/ops";
import { RULES, limitPublic } from "@/server/rate-limit";

export const dynamic = "force-dynamic";
// 60 s fits every Vercel plan. Maintenance works in batches, so the next call continues the rest.
export const maxDuration = 60;

/**
 * One maintenance pass, for hosts where the server does not stay running (Vercel) or when a
 * scheduler is preferred. Call it every minute with `Authorization: Bearer $CRON_SECRET`; Vercel
 * Cron does that by itself. A Redis lock makes overlapping calls harmless.
 */
async function handle(request: Request) {
  const { CRON_SECRET } = getEnv();
  if (!CRON_SECRET) return new Response("Not found.", { status: 404 });
  const limited = await limitPublic(request, RULES.health);
  if (limited) return limited;
  if (!hasBearer(request, CRON_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const ran = await runMaintenance();
    return NextResponse.json({ ok: true, ran }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[maintenance] Run failed:", error);
    return NextResponse.json({ ok: false, error: "maintenance_failed" }, { status: 500 });
  }
}

export { handle as GET, handle as POST };

import type { HealthReport } from "@clipping/shared";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/** Liveness: the process is serving requests. Dependencies are checked by /ready. */
export function GET() {
  return NextResponse.json<HealthReport>({ service: "web", status: "ok", checks: {} });
}

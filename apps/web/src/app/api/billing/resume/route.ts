import { NextResponse } from "next/server";
import { billingOffResponse } from "@/server/billing/enabled";
import { withUser } from "@/server/api";
import { resumeSubscription } from "@/server/billing/service";

/** Takes back a cancellation while the paid period is still running. */
export function POST(request: Request) {
  const off = billingOffResponse();
  if (off) return off;
  return withUser(request, async (user) => {
    await resumeSubscription(user.id);
    return NextResponse.json({ ok: true });
  });
}

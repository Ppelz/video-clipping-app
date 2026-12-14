import { NextResponse } from "next/server";
import { billingOffResponse } from "@/server/billing/enabled";
import { withUser } from "@/server/api";
import { getBillingSummary } from "@/server/billing/service";

/** The plan, what has been used, the plans on offer and recent payments. */
export function GET(request: Request) {
  const off = billingOffResponse();
  if (off) return off;
  return withUser(request, async (user) =>
    NextResponse.json(await getBillingSummary(user.id), {
      headers: { "Cache-Control": "private, no-store" },
    }),
  );
}

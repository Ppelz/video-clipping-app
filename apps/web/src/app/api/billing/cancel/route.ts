import { NextResponse } from "next/server";
import { billingOffResponse } from "@/server/billing/enabled";
import { withUser } from "@/server/api";
import { cancelSubscription } from "@/server/billing/service";

/** Stops renewal. The plan stays until the end of the paid period. */
export function POST(request: Request) {
  const off = billingOffResponse();
  if (off) return off;
  return withUser(request, async (user) => NextResponse.json(await cancelSubscription(user.id)));
}

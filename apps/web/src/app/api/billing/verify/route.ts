import { NextResponse } from "next/server";
import { billingOffResponse } from "@/server/billing/enabled";
import { readJson, withUser } from "@/server/api";
import { verifyCheckout } from "@/server/billing/service";

/** Asks the payment provider what happened to a checkout, and grants the plan if it was paid. */
export function POST(request: Request) {
  const off = billingOffResponse();
  if (off) return off;
  return withUser(request, async (user) =>
    NextResponse.json(await verifyCheckout(user.id, await readJson(request))),
  );
}

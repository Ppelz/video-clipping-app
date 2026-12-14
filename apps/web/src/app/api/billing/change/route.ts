import { NextResponse } from "next/server";
import { billingOffResponse } from "@/server/billing/enabled";
import { readJson, withUser } from "@/server/api";
import { changePlan } from "@/server/billing/service";

/** Chooses a plan: a payment page for a higher one, a booked change or cancellation for a lower one. */
export function POST(request: Request) {
  const off = billingOffResponse();
  if (off) return off;
  return withUser(request, async (user) =>
    NextResponse.json(await changePlan(user.id, await readJson(request))),
  );
}

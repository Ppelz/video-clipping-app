import { NextResponse } from "next/server";
import { billingOffResponse } from "@/server/billing/enabled";
import { withUser } from "@/server/api";
import { getPaymentMethodLink } from "@/server/billing/service";

/** A page at the payment provider where the card behind the subscription can be changed. */
export function GET(request: Request) {
  const off = billingOffResponse();
  if (off) return off;
  return withUser(request, async (user) =>
    NextResponse.json(await getPaymentMethodLink(user.id), {
      headers: { "Cache-Control": "private, no-store" },
    }),
  );
}

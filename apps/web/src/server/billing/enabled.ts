import "server-only";
import { getEnv } from "../env";

export const billingEnabled = () => getEnv().BILLING_ENABLED === "true";

/** The answer billing routes give when billing is turned off (BILLING_ENABLED=false). */
export function billingOffResponse(): Response | null {
  return billingEnabled() ? null : new Response("Not found.", { status: 404 });
}

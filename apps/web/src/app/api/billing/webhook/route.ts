import { billingOffResponse } from "@/server/billing/enabled";
import { handleWebhook } from "@/server/billing/service";
import { RULES, limitPublic } from "@/server/rate-limit";

const MAX_BODY_BYTES = 1_000_000;

/** Reads the body, giving up as soon as it passes the cap instead of buffering all of it. */
async function readCapped(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY_BYTES || !request.body) return declared > MAX_BODY_BYTES ? null : "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Paystack calls this when a payment, renewal or cancellation happens. There is no signed-in
 * user: the signature on the raw body is the proof of who sent it. Not listed in the proxy
 * matcher, so no cookies or redirects are involved.
 */
export async function POST(request: Request) {
  const off = billingOffResponse();
  if (off) return off;
  const limited = await limitPublic(request, RULES.webhook);
  if (limited) return limited;
  const raw = await readCapped(request);
  if (raw === null) return new Response("Too large.", { status: 413 });
  const result = await handleWebhook(raw, {
    signature: request.headers.get("paystack-signature"),
    legacySignature: request.headers.get("x-paystack-signature"),
  });
  return new Response(result.body, { status: result.status });
}

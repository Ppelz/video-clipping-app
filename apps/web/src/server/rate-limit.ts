import "server-only";
import { AppError } from "./errors";
import { getEnv } from "./env";
import { getRedis } from "./redis";

/** At most `max` requests per `windowSeconds`, counted per person (or per address when signed out). */
export interface RateRule {
  name: string;
  max: number;
  windowSeconds: number;
  /** Skip the limit when the caller's address cannot be trusted, rather than share one bucket. */
  needsAddress?: boolean;
}

const minute = (name: string, max: number): RateRule => ({ name, max, windowSeconds: 60 });

/**
 * The limits. They are generous for a person using the app and tight for what is expensive or
 * abusable: starting uploads and imports, starting jobs, payments, and public endpoints.
 */
export const RULES = {
  /** Every signed-in GET. Seeking in a video makes many small requests. */
  read: minute("read", 1200),
  /** Every other signed-in request that changes something. */
  write: minute("write", 240),
  /** Signing upload parts: a large file is hundreds of parts. */
  uploadParts: minute("upload-parts", 900),
  /** Creating projects and importing from links (an import makes the server fetch a URL). */
  ingest: minute("ingest", 30),
  /** Starting analyses, renders and exports and retrying them: each one costs real compute. */
  jobs: minute("jobs", 30),
  /** Changing plan, cancelling, confirming a payment. */
  billing: minute("billing", 20),
  /** Public: the payment provider's webhook, per address. */
  webhook: minute("webhook", 1200),
  /** Public: health checks, which touch the database, Redis and storage. */
  health: minute("health", 120),
  /** Public: emailed-link and sign-in return routes. */
  authReturn: { ...minute("auth-return", 30), needsAddress: true },
} satisfies Record<string, RateRule>;

// Counts and sets the window's expiry in one step, so a crash between the two cannot leave a
// counter that never expires. Returns the count and the seconds left.
const SCRIPT = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('TTL', KEYS[1])
if count == 1 or ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;

export interface RateResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

/**
 * Fixed-window counter in Redis. A burst can straddle two windows and briefly reach twice the
 * limit; that is acceptable for abuse protection and keeps this one round trip. If Redis cannot
 * be reached the request is allowed and the failure is logged: Redis being down already makes
 * most of the app fail, and rate limiting should not be the thing that turns that into an outage.
 */
export async function checkRate(rule: RateRule, subject: string): Promise<RateResult> {
  if (getEnv().RATE_LIMIT_ENABLED === "false") return { allowed: true, retryAfterSeconds: 0 };
  try {
    const [count, ttl] = (await getRedis().eval(
      SCRIPT,
      1,
      `rl:${rule.name}:${subject}`,
      String(rule.windowSeconds),
    )) as [number, number];
    return { allowed: count <= rule.max, retryAfterSeconds: Math.max(1, ttl) };
  } catch (error) {
    console.error("[rate-limit] Could not check the limit:", (error as Error).message);
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

/** Throws a 429 with Retry-After when the caller is over the rule. */
export async function enforceRate(rule: RateRule, subject: string): Promise<void> {
  const result = await checkRate(rule, subject);
  if (!result.allowed) {
    throw new AppError(
      "rate_limited",
      `Too many requests. Try again in ${result.retryAfterSeconds} seconds.`,
      429,
      result.retryAfterSeconds,
    );
  }
}

/**
 * Who a signed-out request is from. Behind one trusted proxy the last X-Forwarded-For entry is
 * the address the proxy saw. Otherwise nothing can be trusted, so everyone shares one bucket.
 */
export function clientAddress(request: Request): string {
  if (getEnv().TRUST_PROXY !== "true") return "shared";
  const forwarded = request.headers.get("x-forwarded-for");
  const last = forwarded?.split(",").at(-1)?.trim();
  return last && last.length <= 64 ? last : "shared";
}

/** For public routes: answers 429 as a plain Response. */
export async function limitPublic(request: Request, rule: RateRule): Promise<Response | null> {
  const address = clientAddress(request);
  if (rule.needsAddress && address === "shared") return null;
  const result = await checkRate(rule, address);
  if (result.allowed) return null;
  return new Response("Too many requests.", {
    status: 429,
    headers: { "Retry-After": String(result.retryAfterSeconds) },
  });
}

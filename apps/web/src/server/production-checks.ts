import type { Env } from "./env";

export interface ConfigIssue {
  level: "error" | "warning";
  message: string;
}

/**
 * Loopback addresses and single-label names such as "redis" or "garage", which are Docker or
 * private-network service names. Everything else counts as the public internet.
 */
function isLocalOrInternal(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname)) {
    return true;
  }
  return /^[a-z0-9_-]+$/i.test(hostname);
}

/**
 * Things that must or should be true before real users arrive. Pure, so it can be tested.
 * Errors stop the server from starting when APP_ENV=production; warnings are logged.
 */
export function productionIssues(env: Env, source: Record<string, string | undefined> = {}) {
  const issues: ConfigIssue[] = [];
  const error = (message: string) => issues.push({ level: "error", message });
  const warn = (message: string) => issues.push({ level: "warning", message });

  const app = new URL(env.APP_URL);
  if (app.protocol !== "https:" && !isLocalOrInternal(app.hostname)) {
    error("APP_URL must be an https:// address. Auth emails, cookies and the CSP depend on it.");
  }
  if (app.pathname !== "/" || app.search) warn("APP_URL should be the bare origin, e.g. https://app.example.com");

  const storage = new URL(env.S3_ENDPOINT);
  if (storage.protocol !== "https:" && !isLocalOrInternal(storage.hostname)) {
    error("S3_ENDPOINT must be https:// for a storage service on the internet.");
  }
  const redis = new URL(env.REDIS_URL);
  if (!redis.password && !isLocalOrInternal(redis.hostname)) {
    error("REDIS_URL has no password. A Redis server on the internet must require one.");
  }
  if (redis.protocol !== "rediss:" && !isLocalOrInternal(redis.hostname)) {
    warn("REDIS_URL uses redis://. Use rediss:// so jobs and rate-limit data are encrypted in transit.");
  }
  const database = new URL(env.DATABASE_URL);
  if (!isLocalOrInternal(database.hostname) && !/sslmode=(require|verify-ca|verify-full)/.test(database.search)) {
    warn("DATABASE_URL has no sslmode=require. Managed databases should be reached over TLS.");
  }
  if (!env.SUPABASE_URL) warn("SUPABASE_URL is not set, so nobody can sign in.");
  if (env.BILLING_ENABLED === "true") {
    if (!env.PAYSTACK_SECRET_KEY) warn("PAYSTACK_SECRET_KEY is not set, so nobody can pay.");
    if (env.PAYSTACK_SECRET_KEY?.startsWith("sk_test_")) {
      warn("PAYSTACK_SECRET_KEY is a test key: payments will not be real.");
    }
  }
  if (!env.ALLOWED_EMAILS) {
    warn("ALLOWED_EMAILS is not set: anyone who can sign up can use this installation.");
  }
  if (!env.ERROR_REPORTING_DSN) warn("ERROR_REPORTING_DSN is not set: errors are only in the logs.");
  if (!env.OPS_TOKEN) warn("OPS_TOKEN is not set: /api/internal/queue is off.");
  if (env.MAINTENANCE_IN_PROCESS === "false" && !env.CRON_SECRET) {
    error("MAINTENANCE_IN_PROCESS=false needs CRON_SECRET, or nothing runs background maintenance.");
  }
  if (env.LOG_FORMAT !== "json") warn("LOG_FORMAT is not json: log platforms cannot index fields.");
  if (env.RATE_LIMIT_ENABLED === "false") error("RATE_LIMIT_ENABLED=false must not be used in production.");
  if (source.VERCEL && env.TRUST_PROXY !== "true") {
    warn("On Vercel set TRUST_PROXY=true so rate limits see each caller's address.");
  }
  return issues;
}

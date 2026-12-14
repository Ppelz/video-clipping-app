import { z } from "zod";

const url = (protocol: RegExp) => z.url({ protocol });
const optionalString = z.preprocess((v) => (v === "" ? undefined : v), z.string().optional());

// Not imported from auth/allow-list.ts: scripts load this file directly and cannot resolve imports.
const validAllowEntry = (entry: string) =>
  entry.trim() === "" || /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(entry.trim());

const envSchema = z
  .object({
    DATABASE_URL: url(/^postgres(ql)?$/),
    REDIS_URL: url(/^rediss?$/),
    APP_URL: url(/^https?$/),
    /**
     * Where the web app can reach the processor's health endpoints. Optional: without it the
     * processor is judged by the heartbeats it writes to Redis, which needs no network path.
     */
    PROCESSOR_URL: z.preprocess((v) => (v === "" ? undefined : v), url(/^https?$/).optional()),
    SUPABASE_URL: z.preprocess((v) => (v === "" ? undefined : v), url(/^https?$/).optional()),
    SUPABASE_PUBLISHABLE_KEY: optionalString,
    /** Cloudflare R2 or any S3-compatible service, shared with the processor. */
    S3_ENDPOINT: url(/^https?$/),
    /** The address browsers use, when it differs from the one servers use. */
    S3_PUBLIC_ENDPOINT: z.preprocess((v) => (v === "" ? undefined : v), url(/^https?$/).optional()),
    S3_REGION: z.preprocess((v) => (v === "" ? undefined : v), z.string().default("auto")),
    S3_BUCKET: z.string().min(3),
    S3_ACCESS_KEY_ID: z.string().min(1),
    S3_SECRET_ACCESS_KEY: z.string().min(1),
    S3_FORCE_PATH_STYLE: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.enum(["true", "false"]).default("true"),
    ),
    /** Start an analysis when a video finishes processing, if AI services are configured. */
    ANALYSIS_AUTO: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.enum(["true", "false"]).default("true"),
    ),
    /** Longer videos are not analyzed, which bounds the cost of one request. */
    ANALYSIS_MAX_MINUTES: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().positive().max(720).default(180),
    ),
    CLIP_MIN_SECONDS: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().min(5).max(600).default(15),
    ),
    CLIP_MAX_SECONDS: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().min(10).max(900).default(90),
    ),
    CLIP_MAX_COUNT: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(1).max(30).default(10),
    ),
    /** Unfinished uploads older than this are removed. */
    UPLOAD_EXPIRY_HOURS: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().positive().max(720).default(24),
    ),
    MAX_UPLOAD_MB: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().positive().max(20_000).default(2048),
    ),
    /** 4K export is CPU, memory and time hungry: off unless the processor is sized for it. */
    EXPORT_ALLOW_4K: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.enum(["true", "false"]).default("false"),
    ),
    /** How long a download link stays valid. A new one is issued on every download. */
    EXPORT_DOWNLOAD_URL_SECONDS: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(2).max(3600).default(600),
    ),
    /** Finished export files are removed this many days after they were made. */
    EXPORT_RETENTION_DAYS: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(1).max(365).default(30),
    ),
    /**
     * Paystack secret key (sk_test_... or sk_live_...). Without it plans and limits still work,
     * but nobody can pay: the billing page says so.
     */
    PAYSTACK_SECRET_KEY: optionalString,
    /** The webhook signing secret from the Paystack dashboard (whsec_...), if it has one. */
    PAYSTACK_WEBHOOK_SECRET: optionalString,
    /** Only changed to point tests at a stand-in server. */
    PAYSTACK_BASE_URL: z.preprocess(
      (v) => (v === "" ? undefined : v),
      url(/^https?$/).default("https://api.paystack.co"),
    ),
    /** Days a paid plan keeps working after a renewal payment fails. */
    BILLING_GRACE_DAYS: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(0).max(30).default(3),
    ),
    /** Turns request rate limiting off. Only for load tests; leave it on. */
    RATE_LIMIT_ENABLED: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.enum(["true", "false"]).default("true"),
    ),
    /**
     * Set to "true" only when exactly one reverse proxy you control sits in front of the app and
     * appends the caller's address to X-Forwarded-For. Without it, requests that are not signed
     * in share one rate-limit bucket instead of trusting a header anyone can forge.
     */
    TRUST_PROXY: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.enum(["true", "false"]).default("false"),
    ),
    /**
     * Comma-separated email addresses allowed to use this installation. Anyone else is refused
     * by the server even if they hold a valid Supabase account. Empty: no restriction.
     */
    ALLOWED_EMAILS: z
      .preprocess((v) => (v === "" ? undefined : v), z.string().optional())
      .refine((value) => (value ?? "").split(",").every(validAllowEntry), {
        message: "ALLOWED_EMAILS must be a comma-separated list of email addresses",
      }),
    /**
     * "false" switches plans, limits, pricing and Paystack off: everyone allowed gets the whole
     * product with no allowances. For a personal installation.
     */
    BILLING_ENABLED: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.enum(["true", "false"]).default("true"),
    ),
    /** "production" turns on the startup checks in production-checks.ts. Set it in production. */
    APP_ENV: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.enum(["development", "production"]).default("development"),
    ),
    /** Largest number of database connections one server process holds. */
    DATABASE_POOL_MAX: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(1).max(100).default(10),
    ),
    /** Idle database connections are closed after this long. */
    DATABASE_POOL_IDLE_MS: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(1000).max(600_000).default(30_000),
    ),
    /** A database query running longer than this is cancelled. 0 turns the limit off. */
    DATABASE_STATEMENT_TIMEOUT_MS: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.coerce.number().int().min(0).max(600_000).default(30_000),
    ),
    /** "json" writes one JSON object per line for log platforms. */
    LOG_FORMAT: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.enum(["text", "json"]).default("text"),
    ),
    /** Shared with the processor, which writes it in capitals: case does not matter. */
    LOG_LEVEL: z.preprocess(
      (v) => {
        if (typeof v !== "string" || v === "") return undefined;
        const level = v.toLowerCase();
        return level === "warning" ? "warn" : level;
      },
      z.enum(["debug", "info", "warn", "error"]).default("info"),
    ),
    /** Sentry-compatible DSN (Sentry, GlitchTip, Bugsink). Empty turns error reporting off. */
    ERROR_REPORTING_DSN: z.preprocess((v) => (v === "" ? undefined : v), url(/^https?$/).optional()),
    ERROR_REPORTING_ENVIRONMENT: optionalString,
    /** Shown with reported errors, e.g. a git commit. Vercel's commit SHA is used if unset. */
    APP_RELEASE: optionalString,
    /** Protects /api/internal/queue. Unset turns the endpoint off. At least 32 characters. */
    OPS_TOKEN: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(32).optional()),
    /**
     * Protects /api/internal/maintenance, which an external scheduler calls every minute.
     * Vercel Cron sends it automatically. Unset turns the endpoint off. At least 32 characters.
     */
    CRON_SECRET: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(32).optional()),
    /**
     * "false" stops this process from running background maintenance itself. Set it where the
     * process is short lived (Vercel) and call /api/internal/maintenance from a scheduler.
     */
    MAINTENANCE_IN_PROCESS: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.enum(["true", "false"]).default("true"),
    ),
    /** Set to "true" once the Google provider is enabled in Supabase. */
    AUTH_GOOGLE_ENABLED: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.enum(["true", "false"]).default("false"),
    ),
  })
  .refine((env) => Boolean(env.SUPABASE_URL) === Boolean(env.SUPABASE_PUBLISHABLE_KEY), {
    message: "SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY must be set together",
    path: ["SUPABASE_URL"],
  });

export type Env = z.infer<typeof envSchema>;

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (result.success) return result.data;

  // Report variable names and reasons only; never echo values.
  const problems = result.error.issues
    .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
    .join("\n");
  throw new Error(`Invalid environment configuration:\n${problems}`);
}

let cached: Env | undefined;

/** Validated lazily so that `next build` does not require runtime secrets. */
export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}

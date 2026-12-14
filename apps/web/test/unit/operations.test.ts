import { describe, expect, it, vi } from "vitest";
import { poolConfig } from "@/server/db";
import { parseEnv } from "@/server/env";
import { ErrorReporter, parseDsn, parseStack, redact } from "@/server/error-reporting";
import { formatEntry } from "@/server/log";
import { hasBearer } from "@/server/ops";
import { productionIssues } from "@/server/production-checks";

const base = {
  DATABASE_URL: "postgresql://u:p@db.example.com:5432/app?sslmode=require",
  REDIS_URL: "rediss://default:secretpassword@redis.example.com:6379",
  APP_URL: "https://app.example.com",
  S3_ENDPOINT: "https://abc.r2.cloudflarestorage.com",
  S3_BUCKET: "media",
  S3_ACCESS_KEY_ID: "key",
  S3_SECRET_ACCESS_KEY: "secret",
  SUPABASE_URL: "https://x.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "pk",
  PAYSTACK_SECRET_KEY: "sk_live_x",
  ERROR_REPORTING_DSN: "https://key@errors.example.com/1",
  OPS_TOKEN: "o".repeat(32),
  LOG_FORMAT: "json",
  APP_ENV: "production",
  ALLOWED_EMAILS: "me@example.com",
};

describe("new environment variables", () => {
  it("have safe defaults and treat empty values as unset", () => {
    const env = parseEnv({ ...base, DATABASE_POOL_MAX: "", LOG_LEVEL: "", PROCESSOR_URL: "", OPS_TOKEN: "" });
    expect(env.DATABASE_POOL_MAX).toBe(10);
    expect(env.DATABASE_STATEMENT_TIMEOUT_MS).toBe(30_000);
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.PROCESSOR_URL).toBeUndefined();
    expect(env.OPS_TOKEN).toBeUndefined();
    expect(env.MAINTENANCE_IN_PROCESS).toBe("true");
  });

  it("accept the processor's capitalised LOG_LEVEL", () => {
    expect(parseEnv({ ...base, LOG_LEVEL: "INFO" }).LOG_LEVEL).toBe("info");
    expect(parseEnv({ ...base, LOG_LEVEL: "WARNING" }).LOG_LEVEL).toBe("warn");
    expect(() => parseEnv({ ...base, LOG_LEVEL: "loud" })).toThrow(/LOG_LEVEL/);
  });

  it("reject weak tokens, bad pool sizes and an unknown APP_ENV", () => {
    expect(() => parseEnv({ ...base, OPS_TOKEN: "short" })).toThrow(/OPS_TOKEN/);
    expect(() => parseEnv({ ...base, CRON_SECRET: "short" })).toThrow(/CRON_SECRET/);
    expect(() => parseEnv({ ...base, DATABASE_POOL_MAX: "0" })).toThrow(/DATABASE_POOL_MAX/);
    expect(() => parseEnv({ ...base, APP_ENV: "staging" })).toThrow(/APP_ENV/);
  });
});

describe("poolConfig", () => {
  it("passes the limits to the pool", () => {
    const env = parseEnv({ ...base, DATABASE_POOL_MAX: "4", DATABASE_STATEMENT_TIMEOUT_MS: "5000" });
    expect(poolConfig(env)).toMatchObject({ max: 4, idleTimeoutMillis: 30_000, statement_timeout: 5000 });
  });

  it("omits the statement timeout when it is 0", () => {
    const env = parseEnv({ ...base, DATABASE_STATEMENT_TIMEOUT_MS: "0" });
    expect(poolConfig(env)).not.toHaveProperty("statement_timeout");
  });
});

describe("productionIssues", () => {
  const issues = (overrides: Record<string, string> = {}, source = {}) =>
    productionIssues(parseEnv({ ...base, ...overrides }), source);

  it("accepts a complete production configuration", () => {
    expect(issues()).toEqual([]);
  });

  it("refuses insecure public addresses", () => {
    const errors = issues({
      APP_URL: "http://app.example.com",
      S3_ENDPOINT: "http://storage.example.com",
      REDIS_URL: "redis://redis.example.com:6379",
    }).filter((i) => i.level === "error");
    expect(errors.map((e) => e.message).join("\n")).toMatch(/APP_URL[\s\S]*S3_ENDPOINT[\s\S]*REDIS_URL/);
  });

  it("treats every loopback form as local", () => {
    for (const host of ["localhost", "127.0.0.1", "127.0.1.1", "[::1]"]) {
      const result = issues({ APP_URL: `http://${host}:3000` });
      expect(result.filter((i) => i.level === "error")).toEqual([]);
    }
    const errors = issues({ APP_URL: "http://203.0.113.5" }).filter((i) => i.level === "error");
    expect(errors).toHaveLength(1);
  });

  it("allows plain http between containers and on localhost", () => {
    const result = issues({
      APP_URL: "http://localhost:3000",
      S3_ENDPOINT: "http://garage:3900",
      REDIS_URL: "redis://redis:6379",
      DATABASE_URL: "postgresql://u:p@postgres:5432/app",
    });
    expect(result.filter((i) => i.level === "error")).toEqual([]);
  });

  it("needs CRON_SECRET when in-process maintenance is off, and forbids disabling rate limits", () => {
    const messages = issues({ MAINTENANCE_IN_PROCESS: "false", RATE_LIMIT_ENABLED: "false" })
      .filter((i) => i.level === "error")
      .map((i) => i.message);
    expect(messages.some((m) => m.includes("CRON_SECRET"))).toBe(true);
    expect(messages.some((m) => m.includes("RATE_LIMIT_ENABLED"))).toBe(true);
  });

  it("warns about missing monitoring, TLS and Vercel proxy trust", () => {
    const warnings = issues(
      {
        ERROR_REPORTING_DSN: "",
        OPS_TOKEN: "",
        LOG_FORMAT: "text",
        PAYSTACK_SECRET_KEY: "sk_test_x",
        DATABASE_URL: "postgresql://u:p@db.example.com:5432/app",
      },
      { VERCEL: "1" },
    )
      .filter((i) => i.level === "warning")
      .map((i) => i.message)
      .join("\n");
    for (const needle of ["ERROR_REPORTING_DSN", "OPS_TOKEN", "LOG_FORMAT", "test key", "sslmode", "TRUST_PROXY"]) {
      expect(warnings).toContain(needle);
    }
  });
});

describe("hasBearer", () => {
  const request = (authorization?: string) =>
    new Request("https://x.test", { headers: authorization ? { authorization } : {} });
  const secret = "s".repeat(40);

  it("accepts only the exact token", () => {
    expect(hasBearer(request(`Bearer ${secret}`), secret)).toBe(true);
    expect(hasBearer(request(`Bearer ${secret}x`), secret)).toBe(false);
    expect(hasBearer(request(secret), secret)).toBe(false);
    expect(hasBearer(request(), secret)).toBe(false);
  });

  it("rejects everything when no secret is configured", () => {
    expect(hasBearer(request("Bearer "), undefined)).toBe(false);
    expect(hasBearer(request("Bearer undefined"), undefined)).toBe(false);
  });
});

describe("redact", () => {
  it("strips query strings, URL credentials and auth headers", () => {
    const cleaned = redact(
      "fetch https://b.example/k?X-Amz-Signature=SECRET failed, redis://u:hunter2@cache:6379, Bearer abc.def",
    );
    expect(cleaned).not.toMatch(/SECRET|hunter2|abc\.def/);
    expect(cleaned).toContain("b.example/k");
  });
});

describe("parseDsn", () => {
  it("builds the envelope endpoint, with a path prefix and port", () => {
    expect(parseDsn("https://key@errors.example.com:8443/sentry/7")).toEqual({
      endpoint: "https://errors.example.com:8443/sentry/api/7/envelope/",
      publicKey: "key",
    });
  });

  it.each(["", "not a url", "ftp://k@h/1", "https://h/1", "https://k@h"])("rejects %j", (dsn) => {
    expect(() => parseDsn(dsn)).toThrow(/DSN/);
  });
});

describe("parseStack", () => {
  it("reads V8 frames oldest first", () => {
    const frames = parseStack("Error: x\n    at inner (/app/a.js:10:5)\n    at /app/b.js:20:1");
    expect(frames).toEqual([
      { function: "<anonymous>", filename: "/app/b.js", lineno: 20 },
      { function: "inner", filename: "/app/a.js", lineno: 10 },
    ]);
  });
});

describe("ErrorReporter", () => {
  const make = (fetchImpl: typeof fetch, now = () => 1_000_000) =>
    new ErrorReporter({
      dsn: "https://key@errors.example.com/42",
      environment: "staging",
      release: "abc",
      fetchImpl,
      now,
    });

  it("sends a redacted envelope and never the request data", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const reporter = make(fetchImpl as unknown as typeof fetch);
    await reporter.capture(
      "Job failed",
      new Error("download https://s3.example/o?X-Amz-Signature=SECRET failed"),
      { route: "/api/x" },
    );

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://errors.example.com/api/42/envelope/");
    expect((init.headers as Record<string, string>)["X-Sentry-Auth"]).toContain("sentry_key=key");
    expect(String(init.body)).not.toContain("SECRET");
    const [header, item, event] = String(init.body).split("\n").map((line) => JSON.parse(line));
    expect(item).toEqual({ type: "event" });
    expect(header.event_id).toBe(event.event_id);
    expect(event).toMatchObject({
      environment: "staging",
      release: "abc",
      tags: { service: "web", route: "/api/x" },
    });
    expect(event.exception.values[0].type).toBe("Error");
  });

  it("sends a repeated error once a minute and caps the rate", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}"));
    let now = 1_000_000;
    const reporter = make(fetchImpl as unknown as typeof fetch, () => now);
    for (let i = 0; i < 5; i++) await reporter.capture("same", new Error("same"));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 61_000;
    await reporter.capture("same", new Error("same"));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 100; i++) await reporter.capture(`distinct ${i}`);
    expect(fetchImpl.mock.calls.length).toBeLessThanOrEqual(31);
  });

  it("never throws when the service is down or refuses", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await expect(
        make((async () => {
          throw new TypeError("fetch failed");
        }) as unknown as typeof fetch).capture("a"),
      ).resolves.toBeUndefined();
      await expect(
        make((async () => new Response("no", { status: 403 })) as unknown as typeof fetch).capture("b"),
      ).resolves.toBeUndefined();
      expect(write).toHaveBeenCalledTimes(2);
    } finally {
      write.mockRestore();
    }
  });
});

describe("formatEntry", () => {
  const at = new Date("2026-12-13T10:00:00.000Z");

  it("writes a JSON line with component, message and error", () => {
    const line = JSON.parse(formatEntry("error", ["[billing] Webhook %s failed:", "charge.success", new Error("boom")], {}, at));
    expect(line).toMatchObject({
      time: "2026-12-13T10:00:00.000Z",
      level: "error",
      service: "web",
      component: "billing",
      message: "Webhook charge.success failed:",
      error: { name: "Error", message: "boom" },
    });
    expect(line.error.stack).toContain("boom");
  });

  it("includes extra fields and copes with a bare error", () => {
    const line = JSON.parse(formatEntry("info", [new Error("only")], { requestId: "r1" }, at));
    expect(line).toMatchObject({ level: "info", message: "only", requestId: "r1" });
  });
});

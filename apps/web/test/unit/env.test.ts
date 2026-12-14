import { describe, expect, it } from "vitest";
import { parseEnv } from "@/server/env";

const valid = {
  DATABASE_URL: "postgresql://u:p@localhost:5432/db",
  REDIS_URL: "redis://localhost:6379",
  APP_URL: "http://localhost:3000",
  PROCESSOR_URL: "http://localhost:8000",
  S3_ENDPOINT: "http://localhost:3900",
  S3_BUCKET: "media",
  S3_ACCESS_KEY_ID: "key",
  S3_SECRET_ACCESS_KEY: "secret",
};

describe("parseEnv", () => {
  it("accepts a configuration without Supabase and treats empty values as unset", () => {
    const env = parseEnv({ ...valid, SUPABASE_URL: "", SUPABASE_PUBLISHABLE_KEY: "" });
    expect(env.SUPABASE_URL).toBeUndefined();
    expect(env.SUPABASE_PUBLISHABLE_KEY).toBeUndefined();
  });

  it("applies storage defaults, treating empty values as unset", () => {
    const env = parseEnv({ ...valid, S3_REGION: "", S3_PUBLIC_ENDPOINT: "" });
    expect(env).toMatchObject({ S3_REGION: "auto", S3_FORCE_PATH_STYLE: "true" });
    expect(env.S3_PUBLIC_ENDPOINT).toBeUndefined();
    expect(env.UPLOAD_EXPIRY_HOURS).toBe(24);
  });

  it("requires both Supabase variables together", () => {
    expect(() => parseEnv({ ...valid, SUPABASE_URL: "https://x.supabase.co" })).toThrow(
      /set together/,
    );
  });

  it("names the invalid variable without printing its value", () => {
    const attempt = () => parseEnv({ ...valid, DATABASE_URL: "mysql://root:hunter2@db/x" });
    expect(attempt).toThrow(/DATABASE_URL/);
    expect(attempt).not.toThrow(/hunter2/);
  });

  it("reports every missing variable", () => {
    expect(() => parseEnv({})).toThrow(
      /DATABASE_URL[\s\S]*REDIS_URL[\s\S]*APP_URL[\s\S]*S3_BUCKET/,
    );
  });

  it("applies analysis defaults and rejects clip limits outside the supported range", () => {
    const env = parseEnv({ ...valid, ANALYSIS_AUTO: "", CLIP_MAX_COUNT: "" });
    expect(env).toMatchObject({
      ANALYSIS_AUTO: "true",
      ANALYSIS_MAX_MINUTES: 180,
      CLIP_MIN_SECONDS: 15,
      CLIP_MAX_SECONDS: 90,
      CLIP_MAX_COUNT: 10,
    });
    expect(() => parseEnv({ ...valid, CLIP_MAX_COUNT: "500" })).toThrow(/CLIP_MAX_COUNT/);
    expect(() => parseEnv({ ...valid, ANALYSIS_AUTO: "maybe" })).toThrow(/ANALYSIS_AUTO/);
  });

  it("has safe export defaults and rejects values that would weaken them", () => {
    const env = parseEnv({ ...valid, EXPORT_ALLOW_4K: "", EXPORT_DOWNLOAD_URL_SECONDS: "" });
    expect(env).toMatchObject({
      EXPORT_ALLOW_4K: "false",
      EXPORT_DOWNLOAD_URL_SECONDS: 600,
      EXPORT_RETENTION_DAYS: 30,
    });
    for (const bad of [
      { EXPORT_ALLOW_4K: "yes" },
      { EXPORT_DOWNLOAD_URL_SECONDS: "0" },
      { EXPORT_DOWNLOAD_URL_SECONDS: "86400" },
      { EXPORT_RETENTION_DAYS: "0" },
    ]) {
      expect(() => parseEnv({ ...valid, ...bad })).toThrow(/Invalid environment/);
    }
  });

  it("treats billing as optional, with a sensible grace period", () => {
    const env = parseEnv({
      ...valid,
      PAYSTACK_SECRET_KEY: "",
      PAYSTACK_WEBHOOK_SECRET: "",
      BILLING_GRACE_DAYS: "",
    });
    expect(env.BILLING_GRACE_DAYS).toBe(3);
    expect(env.PAYSTACK_BASE_URL).toBe("https://api.paystack.co");
    expect(env.PAYSTACK_SECRET_KEY || undefined).toBeUndefined();
    expect(parseEnv({ ...valid, BILLING_GRACE_DAYS: "0" }).BILLING_GRACE_DAYS).toBe(0);
    for (const bad of [
      { BILLING_GRACE_DAYS: "-1" },
      { BILLING_GRACE_DAYS: "31" },
      { PAYSTACK_BASE_URL: "not a url" },
    ]) {
      expect(() => parseEnv({ ...valid, ...bad })).toThrow(/Invalid environment/);
    }
  });

  it("keeps rate limiting on and the proxy untrusted unless told otherwise", () => {
    const env = parseEnv({ ...valid, RATE_LIMIT_ENABLED: "", TRUST_PROXY: "" });
    expect(env).toMatchObject({ RATE_LIMIT_ENABLED: "true", TRUST_PROXY: "false" });
    expect(parseEnv({ ...valid, TRUST_PROXY: "true" }).TRUST_PROXY).toBe("true");
    for (const bad of [{ RATE_LIMIT_ENABLED: "off" }, { TRUST_PROXY: "1" }]) {
      expect(() => parseEnv({ ...valid, ...bad })).toThrow(/Invalid environment/);
    }
  });
});

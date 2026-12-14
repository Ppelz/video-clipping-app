import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const valid = {
  DATABASE_URL: "postgresql://u:p@db.example.com:5432/d?sslmode=require",
  REDIS_URL: "rediss://:secret@redis.example.com:6379",
  APP_URL: "https://app.example.com",
  S3_ENDPOINT: "https://s3.example.com",
  S3_BUCKET: "clips-bucket",
  S3_ACCESS_KEY_ID: "key",
  S3_SECRET_ACCESS_KEY: "secret",
};

async function problem(env: Record<string, string>) {
  vi.resetModules();
  for (const key of Object.keys(process.env)) vi.stubEnv(key, undefined as unknown as string);
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const { configProblem } = await import("@/server/config-gate");
  return configProblem(env);
}

describe("configProblem", () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllEnvs());

  it("is null for a complete configuration", async () => {
    expect(await problem(valid)).toBeNull();
  });

  it("names every missing or malformed setting and never echoes a value", async () => {
    const text = await problem({ ...valid, REDIS_URL: "not-a-url-secret123", S3_BUCKET: "" });
    expect(text).toMatch(/Invalid environment configuration/);
    expect(text).toMatch(/REDIS_URL/);
    expect(text).toMatch(/S3_BUCKET/);
    expect(text).not.toMatch(/secret123/);
  });

  it("reports failed production safety checks only when APP_ENV=production", async () => {
    const bad = { ...valid, MAINTENANCE_IN_PROCESS: "false" };
    expect(await problem(bad)).toBeNull();
    expect(await problem({ ...bad, APP_ENV: "production" })).toMatch(/CRON_SECRET/);
  });
});

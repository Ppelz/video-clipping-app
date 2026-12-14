/** End-to-end check that a running stack is wired together. */
import { healthReportSchema } from "@clipping/shared";
import { afterAll, describe, expect, it } from "vitest";
import { getDb } from "@/server/db";
import { getEnv } from "@/server/env";

afterAll(async () => {
  await getDb().$disconnect();
});

describe("running stack", () => {
  it("web reports database, Redis, storage and processor as up", async () => {
    const response = await fetch(new URL("/api/health/ready", getEnv().APP_URL));
    const report = healthReportSchema.parse(await response.json());
    expect(response.status).toBe(200);
    expect(report.checks).toMatchObject({
      database: "up",
      redis: "up",
      storage: "up",
      processor: "up",
    });
  });

  it("has the database migrations applied", async () => {
    await expect(getDb().user.count()).resolves.toBeGreaterThanOrEqual(0);
  });

  it("protects the ingestion APIs from signed-out requests", async () => {
    for (const path of ["/api/projects", "/api/imports"]) {
      const response = await fetch(new URL(path, getEnv().APP_URL), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      // 401 with sign-in configured, 503 without it.
      expect([401, 503]).toContain(response.status);
    }
  });
});

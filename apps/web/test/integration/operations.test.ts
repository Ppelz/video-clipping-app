/**
 * Production operations against the live stack: the processor's Redis heartbeat, queue
 * monitoring for failed jobs, and the token-protected endpoints.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PROCESSOR_HEARTBEAT_PREFIX } from "@clipping/shared";

const OPS = "o".repeat(40);
const CRON = "c".repeat(40);

async function load(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const redis = await import("@/server/redis");
  const queue = await import("@/server/queue");
  return {
    redis,
    queue,
    heartbeats: await import("@/server/heartbeats"),
    health: await import("@/server/health"),
    ops: await import("@/server/ops"),
    queueRoute: await import("@/app/api/internal/queue/route"),
    maintenanceRoute: await import("@/app/api/internal/maintenance/route"),
    capabilities: await import("@/server/analysis/capabilities"),
  };
}

const call = (handler: (r: Request) => Promise<Response>, token?: string, ip = randomUUID()) =>
  handler(
    new Request("http://localhost/api/internal/x", {
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "x-forwarded-for": ip },
    }),
  );

let modules: Awaited<ReturnType<typeof load>>;
const fakeKey = `${PROCESSOR_HEARTBEAT_PREFIX}test-${randomUUID()}`;

beforeAll(async () => {
  modules = await load({ OPS_TOKEN: OPS, CRON_SECRET: CRON, TRUST_PROXY: "true" });
});

afterAll(async () => {
  await modules.redis.getRedis().del(fakeKey);
  await modules.queue.closeMediaQueue();
  await modules.redis.closeRedis();
});

describe("processor heartbeat", () => {
  it("is written by the running processor with its capabilities and an expiry", async () => {
    const beats = await vi.waitFor(
      async () => {
        const found = await modules.heartbeats.readHeartbeats();
        expect(found.some((b) => !b.instance.startsWith("test-"))).toBe(true);
        return found;
      },
      { timeout: 20_000, interval: 500 },
    );
    const real = beats.find((b) => !b.instance.startsWith("test-"))!;
    expect(real.workerRunning).toBe(true);
    expect(real.concurrency).toBeGreaterThanOrEqual(1);
    expect(real.capabilities).toHaveProperty("llm");

    const keys = await modules.redis.getRedis().keys(`${PROCESSOR_HEARTBEAT_PREFIX}*`);
    const ttl = await modules.redis.getRedis().ttl(keys[0]!);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30);
  });

  it("ignores values it cannot trust", async () => {
    await modules.redis.getRedis().set(fakeKey, "{not json", "EX", 30);
    const beats = await modules.heartbeats.readHeartbeats();
    expect(beats.find((b) => b.instance === fakeKey)).toBeUndefined();
    await modules.redis.getRedis().set(fakeKey, JSON.stringify({ instance: "x" }), "EX", 30);
    expect((await modules.heartbeats.readHeartbeats()).length).toBeGreaterThanOrEqual(1);
  });

  it("makes readiness and capabilities work without PROCESSOR_URL", async () => {
    const m = await load({ PROCESSOR_URL: "", OPS_TOKEN: OPS, CRON_SECRET: CRON });
    try {
      const report = await m.health.getReadiness();
      expect(report.checks.processor).toBe("up");
      expect(report.status).toBe("ok");
      const capabilities = await m.capabilities.getCapabilities();
      expect(capabilities).toEqual(expect.objectContaining({ llm: expect.anything() }));
    } finally {
      await m.queue.closeMediaQueue();
      await m.redis.closeRedis();
      modules = await load({ OPS_TOKEN: OPS, CRON_SECRET: CRON, TRUST_PROXY: "true" });
    }
  });
});

describe("/api/internal/queue", () => {
  it("answers 404 when no token is configured, 401 without or with a wrong one", async () => {
    const off = await load({ OPS_TOKEN: "", CRON_SECRET: CRON });
    expect((await call(off.queueRoute.GET, OPS)).status).toBe(404);
    await off.queue.closeMediaQueue();
    await off.redis.closeRedis();
    modules = await load({ OPS_TOKEN: OPS, CRON_SECRET: CRON, TRUST_PROXY: "true" });

    expect((await call(modules.queueRoute.GET)).status).toBe(401);
    expect((await call(modules.queueRoute.GET, "w".repeat(40))).status).toBe(401);
  });

  it("reports counts and live processors, and shows why a job failed without its payload", async () => {
    // A payload the processor refuses permanently, so the job fails at once without retries.
    const job = await modules.queue.getMediaQueue().add("video.process", {
      secretMarker: "do-not-leak",
    });
    await vi.waitFor(
      async () => {
        expect(await job.getState()).toBe("failed");
      },
      { timeout: 20_000, interval: 300 },
    );

    const response = await call(modules.queueRoute.GET, OPS);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const report = await response.json();
    expect(report.status).toBe("ok");
    expect(report.counts.failed).toBeGreaterThanOrEqual(1);
    expect(report.processors.length).toBeGreaterThanOrEqual(1);
    const failure = report.recentFailures.find((f: { id: string }) => f.id === job.id);
    expect(failure.job).toBe("video.process");
    expect(failure.reason).toMatch(/Invalid job payload/);
    expect(JSON.stringify(report)).not.toContain("do-not-leak");

    await job.remove();
  });
});

describe("/api/internal/maintenance", () => {
  it("is off without a secret and refuses a wrong one", async () => {
    const off = await load({ OPS_TOKEN: OPS, CRON_SECRET: "" });
    expect((await call(off.maintenanceRoute.GET, CRON)).status).toBe(404);
    await off.queue.closeMediaQueue();
    await off.redis.closeRedis();
    modules = await load({ OPS_TOKEN: OPS, CRON_SECRET: CRON, TRUST_PROXY: "true" });

    expect((await call(modules.maintenanceRoute.GET)).status).toBe(401);
    expect((await call(modules.maintenanceRoute.POST, OPS)).status).toBe(401);
  });

  it("runs one pass, and an overlapping call does nothing", async () => {
    // The live web server also runs maintenance; clear its lock so this call is the one that runs.
    await modules.redis.getRedis().del("clipping:maintenance");
    const first = await call(modules.maintenanceRoute.GET, CRON);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, ran: true });

    const second = await call(modules.maintenanceRoute.POST, CRON);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true, ran: false });
  });
});

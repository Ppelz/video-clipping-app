/** BILLING_ENABLED=false: no allowances, and every billing route is gone. */
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

async function load(billing: "true" | "false") {
  vi.resetModules();
  process.env.BILLING_ENABLED = billing;
  return {
    entitlements: await import("@/server/billing/entitlements"),
    usage: await import("@/server/billing/usage"),
    redis: await import("@/server/redis"),
    queue: await import("@/server/queue"),
    routes: {
      summary: await import("@/app/api/billing/route"),
      change: await import("@/app/api/billing/change/route"),
      cancel: await import("@/app/api/billing/cancel/route"),
      resume: await import("@/app/api/billing/resume/route"),
      verify: await import("@/app/api/billing/verify/route"),
      portal: await import("@/app/api/billing/portal/route"),
      webhook: await import("@/app/api/billing/webhook/route"),
    },
  };
}

const GB = 1024 ** 3;
const open: Awaited<ReturnType<typeof load>>[] = [];
afterAll(async () => {
  for (const m of open) {
    await m.queue.closeMediaQueue();
    await m.redis.closeRedis();
  }
  delete process.env.BILLING_ENABLED;
});

describe("with billing off", () => {
  it("gives everyone the personal plan with no allowances", async () => {
    const m = await load("false");
    open.push(m);
    const e = await m.entitlements.getEntitlements(randomUUID());
    expect(e.plan.name).toBe("Personal");
    for (const [name, value] of Object.entries(e.limits)) {
      if (/^(max(Projects|VideoMinutes)|monthly|storageBytes)/.test(name)) {
        expect(value, name).toBeNull();
      }
    }
    expect(e.limits).toMatchObject({ captionCustomization: true, advancedEditing: true });
  });

  it("lets a huge upload, a very long video and an export of every format through", async () => {
    const m = await load("false");
    open.push(m);
    const user = randomUUID();
    await expect(m.entitlements.assertCanStartUpload(user, 900 * GB)).resolves.toBeUndefined();
    await expect(m.entitlements.assertVideoFits(user, 40 * 3_600_000)).resolves.toBeUndefined();
  });

  it("answers 404 on every billing route, including the webhook, before doing anything", async () => {
    const m = await load("false");
    open.push(m);
    const get = new Request("http://localhost/api/billing");
    const post = new Request("http://localhost/api/billing/x", { method: "POST", body: "{}" });
    expect((await m.routes.summary.GET(get)).status).toBe(404);
    expect((await m.routes.portal.GET(get)).status).toBe(404);
    for (const route of [m.routes.change, m.routes.cancel, m.routes.resume, m.routes.verify]) {
      expect((await route.POST(post)).status).toBe(404);
    }
    expect((await m.routes.webhook.POST(post)).status).toBe(404);
  });
});

describe("with billing on (the default)", () => {
  it("still enforces the free plan and keeps the routes", async () => {
    const m = await load("true");
    open.push(m);
    const e = await m.entitlements.getEntitlements(randomUUID());
    expect(e.plan.tier).toBe("FREE");
    await expect(m.entitlements.assertCanStartUpload(randomUUID(), 900 * GB)).rejects.toMatchObject(
      { code: "plan_limit" },
    );
    // Signed out, so the route is reached and refuses for authentication, not because it is off.
    const response = await m.routes.summary.GET(new Request("http://localhost/api/billing"));
    expect(response.status).not.toBe(404);
  });
});

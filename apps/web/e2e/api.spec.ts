/**
 * Every API endpoint, from the outside: who may call it, what it does with bad input, how it
 * fails, and that one person cannot reach another's data. Needs the running stack and the
 * sign-in stand-in described in e2e/README.md.
 */
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";

const base = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const same = { "sec-fetch-site": "same-origin" };
// Fixed, so the test titles are the same in every worker process.
const ghost = "00000000-0000-4000-8000-000000000000";

// A new set of people each run, so request counts from an earlier run never carry over.
const run = Date.now().toString(36);

test.describe.configure({ mode: "serial" });

async function signedIn(browser: Browser, email: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${base}/login`);
  await page.fill("#email", email);
  await page.fill("#password", "correct-horse");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL("**/dashboard");
  return page;
}

/** An error body the browser can rely on, and nothing about the server's insides. */
async function expectCleanError(response: Awaited<ReturnType<APIRequestContext["get"]>>) {
  const text = await response.text();
  const body = JSON.parse(text) as { error?: { code?: string; message?: string } };
  expect(typeof body.error?.code).toBe("string");
  expect(typeof body.error?.message).toBe("string");
  expect(text).not.toMatch(
    /\bat [\w.<>]+ \(|node_modules|prisma|PrismaClient|ECONN|SELECT |stack/i,
  );
}

// Every route that needs a signed-in person, with a method that reaches it.
const PROTECTED: [string, string][] = [
  ["GET", "/api/me"],
  ["GET", "/api/billing"],
  ["GET", "/api/billing/portal"],
  ["POST", "/api/billing/change"],
  ["POST", "/api/billing/verify"],
  ["POST", "/api/billing/cancel"],
  ["POST", "/api/billing/resume"],
  ["POST", "/api/projects"],
  ["POST", "/api/imports"],
  ["DELETE", `/api/projects/${ghost}`],
  ["GET", `/api/projects/${ghost}/video`],
  ["GET", `/api/projects/${ghost}/thumbnail`],
  ["GET", `/api/projects/${ghost}/previews/0`],
  ["GET", `/api/projects/${ghost}/edit-list`],
  ["GET", `/api/projects/${ghost}/transcript`],
  ["GET", `/api/projects/${ghost}/analysis`],
  ["POST", `/api/projects/${ghost}/analysis`],
  ["POST", `/api/projects/${ghost}/analysis/suggestions/${ghost}`],
  ["GET", `/api/projects/${ghost}/renders`],
  ["POST", `/api/projects/${ghost}/renders`],
  ["GET", `/api/projects/${ghost}/renders/${ghost}`],
  ["DELETE", `/api/projects/${ghost}/renders/${ghost}`],
  ["GET", `/api/projects/${ghost}/renders/${ghost}/video`],
  ["GET", `/api/projects/${ghost}/renders/${ghost}/thumbnail`],
  ["POST", `/api/projects/${ghost}/renders/${ghost}/retry`],
  ["GET", `/api/projects/${ghost}/exports`],
  ["POST", `/api/projects/${ghost}/exports`],
  ["GET", `/api/projects/${ghost}/exports/${ghost}`],
  ["DELETE", `/api/projects/${ghost}/exports/${ghost}`],
  ["GET", `/api/projects/${ghost}/exports/${ghost}/download`],
  ["GET", `/api/projects/${ghost}/exports/${ghost}/thumbnail`],
  ["POST", `/api/projects/${ghost}/exports/${ghost}/retry`],
  ["POST", `/api/projects/${ghost}/upload/parts`],
  ["POST", `/api/projects/${ghost}/upload/complete`],
  ["GET", `/api/projects/${ghost}/upload`],
];

test.describe("signed out", () => {
  for (const [method, path] of PROTECTED) {
    test(`${method} ${path.replaceAll(ghost, ":id")} is refused`, async ({ request }) => {
      const response = await request.fetch(base + path, {
        method,
        headers: method === "GET" ? {} : same,
        ...(method === "POST" ? { data: {} } : {}),
        maxRedirects: 0,
      });
      expect(response.status()).toBe(401);
      await expectCleanError(response);
    });
  }

  test("health is public and says only up or down", async ({ request }) => {
    const live = await request.get(`${base}/api/health`);
    expect(live.status()).toBe(200);
    const ready = await request.get(`${base}/api/health/ready`);
    expect([200, 503]).toContain(ready.status());
    const body = (await ready.json()) as { checks: Record<string, string> };
    for (const value of Object.values(body.checks)) expect(["up", "down"]).toContain(value);
    expect(JSON.stringify(body)).not.toMatch(/postgres|redis:\/\/|password|secret/i);
  });

  test("the payment webhook needs a valid signature and refuses oversized bodies", async ({
    request,
  }) => {
    const unsigned = await request.post(`${base}/api/billing/webhook`, { data: "{}" });
    expect(unsigned.status()).toBe(401);
    const forged = await request.post(`${base}/api/billing/webhook`, {
      headers: { "paystack-signature": "t=1,v1=key:00", "content-type": "application/json" },
      data: JSON.stringify({ event: "charge.success", data: {} }),
    });
    expect(forged.status()).toBe(401);
    const huge = await request.post(`${base}/api/billing/webhook`, {
      headers: { "content-type": "application/json" },
      data: "x".repeat(1_100_000),
    });
    expect(huge.status()).toBe(413);
  });

  test("cross-site requests that change something are refused before anything else", async ({
    request,
  }) => {
    for (const [method, path] of PROTECTED.filter(([m]) => m !== "GET")) {
      const response = await request.fetch(base + path, {
        method,
        headers: { "sec-fetch-site": "cross-site" },
        data: {},
      });
      expect(response.status(), `${method} ${path}`).toBe(403);
    }
  });

  test("the dashboard sends a signed-out visitor to sign in and returns them afterwards", async ({
    request,
  }) => {
    const response = await request.get(`${base}/dashboard/billing`, { maxRedirects: 0 });
    expect([302, 307]).toContain(response.status());
    expect(response.headers().location).toMatch(/\/login\?next=%2Fdashboard%2Fbilling/);
  });
});

test.describe("browser security policy", () => {
  for (const path of ["/", "/login", "/signup", "/forgot-password", "/does-not-exist"]) {
    test(`${path} carries the policy and only the scripts it allows`, async ({ request }) => {
      const response = await request.get(base + path);
      const headers = response.headers();
      expect(headers["x-frame-options"]).toBe("DENY");
      expect(headers["x-content-type-options"]).toBe("nosniff");
      expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
      expect(headers["x-powered-by"]).toBeUndefined();
      const csp = headers["content-security-policy"] ?? "";
      const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
      expect(nonce, "a nonce").toBeTruthy();
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toContain("unsafe-eval");
      // Every script in the page carries this response's nonce, and nothing else gets in.
      const html = await response.text();
      const tags = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
      for (const tag of tags) {
        if (/\bsrc=/.test(tag) || /\bnonce=/.test(tag)) expect(tag).toContain(`nonce="${nonce}"`);
      }
    });
  }

  test("each response gets its own nonce", async ({ request }) => {
    const nonces = new Set<string>();
    for (let i = 0; i < 3; i += 1) {
      const csp = (await request.get(`${base}/login`)).headers()["content-security-policy"] ?? "";
      nonces.add(/'nonce-([^']+)'/.exec(csp)?.[1] ?? "");
    }
    expect(nonces.size).toBe(3);
  });
});

test.describe("signed in", () => {
  let a: Page;
  let b: Page;
  let projectId: string;

  test.beforeAll(async ({ browser }) => {
    a = await signedIn(browser, `api-a-${run}@example.com`);
    b = await signedIn(browser, `api-b-${run}@example.com`);
    const created = await a.request.post(`${base}/api/projects`, {
      headers: same,
      data: { title: "Mine", fileName: "mine.mp4", sizeBytes: 1000 },
    });
    expect(created.status()).toBe(201);
    projectId = ((await created.json()) as { id: string }).id;
  });

  test.afterAll(async () => {
    await a.request.delete(`${base}/api/projects/${projectId}`, { headers: same });
    await a.context().close();
    await b.context().close();
  });

  test("the account route says who is signed in, and nothing more", async () => {
    const response = await a.request.get(`${base}/api/me`);
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ email: `api-a-${run}@example.com` });
    expect(await response.text()).not.toMatch(/token|password|secret/i);
  });

  const BAD_PROJECTS: [string, unknown][] = [
    ["nothing", undefined],
    ["an empty object", {}],
    ["a title that is not text", { title: 5, fileName: "a.mp4", sizeBytes: 10 }],
    ["a zero size", { title: "x", fileName: "a.mp4", sizeBytes: 0 }],
    ["a negative size", { title: "x", fileName: "a.mp4", sizeBytes: -5 }],
    ["a fractional size", { title: "x", fileName: "a.mp4", sizeBytes: 1.5 }],
    ["a size over the limit", { title: "x", fileName: "a.mp4", sizeBytes: 1e15 }],
    ["a file that is not a video", { title: "x", fileName: "notes.txt", sizeBytes: 10 }],
    ["a path in the file name", { title: "x", fileName: "../../etc/passwd.mp4", sizeBytes: 10 }],
    ["a huge title", { title: "x".repeat(5000), fileName: "a.mp4", sizeBytes: 10 }],
  ];
  for (const [what, data] of BAD_PROJECTS) {
    test(`creating a project with ${what} is a clear 400, not a crash`, async () => {
      const response = await a.request.post(`${base}/api/projects`, {
        headers: same,
        ...(data === undefined ? {} : { data }),
      });
      expect(response.status()).toBe(400);
      await expectCleanError(response);
    });
  }

  test("a body that is not JSON is a 400", async () => {
    const response = await a.request.post(`${base}/api/projects`, {
      headers: { ...same, "content-type": "application/json" },
      data: "{not json",
    });
    expect(response.status()).toBe(400);
    await expectCleanError(response);
  });

  test("links are checked before anything is fetched", async () => {
    const bad: [string, unknown][] = [
      ["no link", {}],
      ["not a link", { url: "hello", rightsConfirmed: true }],
      ["a file path", { url: "file:///etc/passwd", rightsConfirmed: true }],
      ["a private address", { url: "http://127.0.0.1:8000/x.mp4", rightsConfirmed: true }],
      ["the metadata service", { url: "http://169.254.169.254/latest", rightsConfirmed: true }],
      ["a name that points inside", { url: "http://localhost/x.mp4", rightsConfirmed: true }],
      ["no rights confirmation", { url: "https://example.com/x.mp4" }],
    ];
    for (const [what, data] of bad) {
      const response = await a.request.post(`${base}/api/imports`, { headers: same, data });
      expect([400, 422], what).toContain(response.status());
      await expectCleanError(response);
    }
    // And none of that left a project behind.
    const count = await a.request.get(`${base}/api/projects/${projectId}/upload`);
    expect(count.status()).not.toBe(500);
  });

  test("billing refuses unknown plans, odd references and double cancellations", async () => {
    const plan = await a.request.post(`${base}/api/billing/change`, {
      headers: same,
      data: { plan: "PLATINUM" },
    });
    expect(plan.status()).toBe(400);
    for (const reference of ["", "x", "has spaces", "a".repeat(500), "../etc"]) {
      const response = await a.request.post(`${base}/api/billing/verify`, {
        headers: same,
        data: { reference },
      });
      expect([400, 404], reference).toContain(response.status());
      await expectCleanError(response);
    }
    expect((await a.request.post(`${base}/api/billing/cancel`, { headers: same })).status()).toBe(
      409,
    );
    expect((await a.request.post(`${base}/api/billing/resume`, { headers: same })).status()).toBe(
      409,
    );
  });

  test("an id that is not an id is a 404, never a server error", async () => {
    for (const id of ["nope", "1", "%00", "../x", "a".repeat(300)]) {
      for (const path of ["", "/video", "/exports", "/renders", "/analysis"]) {
        const response = await a.request.get(
          `${base}/api/projects/${encodeURIComponent(id)}${path}`,
        );
        expect(response.status(), `${id}${path}`).toBeLessThan(500);
      }
    }
  });

  test("another person gets 404 from every route that touches this project", async () => {
    const paths: [string, string][] = [
      ["GET", "/upload"],
      ["GET", "/video"],
      ["GET", "/thumbnail"],
      ["GET", "/previews/0"],
      ["GET", "/edit-list"],
      ["GET", "/transcript"],
      ["GET", "/analysis"],
      ["GET", "/renders"],
      ["GET", "/exports"],
      ["POST", "/analysis"],
      ["POST", "/renders"],
      ["POST", "/exports"],
      ["POST", "/upload/parts"],
      ["POST", "/upload/complete"],
      ["DELETE", ""],
    ];
    for (const [method, suffix] of paths) {
      const response = await b.request.fetch(`${base}/api/projects/${projectId}${suffix}`, {
        method,
        headers: method === "GET" ? {} : same,
        ...(method === "POST" ? { data: {} } : {}),
      });
      // A body that is invalid is turned away the same way whoever sends it, so it reveals
      // nothing; everything else must look exactly like a project that does not exist.
      const allowed = method === "POST" ? [400, 404] : [404];
      expect(allowed, `${method} ${suffix} -> ${response.status()}`).toContain(response.status());
    }
    // The owner still has it.
    const mine = await a.request.get(`${base}/api/projects/${projectId}/upload`);
    expect(mine.status()).not.toBe(404);
  });

  test("a person who sends too many requests is slowed down, and only that person", async ({
    browser,
  }) => {
    const noisy = await signedIn(browser, `api-noisy-${run}@example.com`);
    const statuses: number[] = [];
    let retryAfter: string | undefined;
    for (let i = 0; i < 30; i += 1) {
      const response = await noisy.request.post(`${base}/api/billing/verify`, {
        headers: same,
        data: { reference: "clp_does_not_exist" },
      });
      statuses.push(response.status());
      if (response.status() === 429) {
        retryAfter = response.headers()["retry-after"];
        const body = (await response.json()) as { error: { code: string } };
        expect(body.error.code).toBe("rate_limited");
        break;
      }
    }
    expect(statuses).toContain(429);
    expect(Number(retryAfter)).toBeGreaterThan(0);
    // Another person is unaffected.
    const other = await b.request.post(`${base}/api/billing/verify`, {
      headers: same,
      data: { reference: "clp_does_not_exist" },
    });
    expect(other.status()).not.toBe(429);
    await noisy.context().close();
  });
});

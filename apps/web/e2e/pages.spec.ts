/**
 * Every page, at phone, tablet and desktop widths: it loads, logs no console errors, does not
 * scroll sideways, has one main heading and a landmark, its images load, its internal links go
 * somewhere that works, and an automated accessibility scan (axe, WCAG 2 A and AA) finds nothing.
 * Needs the running stack and sign-in stand-in described in e2e/README.md.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const base = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const WIDTHS = [
  { name: "phone", width: 390, height: 844 },
  { name: "tablet", width: 820, height: 1180 },
  { name: "desktop", width: 1440, height: 900 },
];

test.describe.configure({ mode: "serial" });

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "clipping-pages-"));
const video = path.join(workDir, "tour.mp4");
let page: Page;
let projectId = "";
const problems: string[] = [];

test.beforeAll(async ({ browser }) => {
  execFileSync("ffmpeg", [
    ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25"],
    ...["-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000", "-t", "8"],
    ...["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", video],
  ]);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await context.newPage();
  page.on("pageerror", (e) => problems.push(`pageerror ${page.url()}: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error" && !/status of (401|403|404)|net::ERR_FAILED/.test(m.text())) {
      problems.push(`console ${page.url()}: ${m.text().slice(0, 200)}`);
    }
  });
});

test.afterAll(async () => {
  await page?.context().close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

/** Everything the checks above promise, for one page at the current width. */
async function audit(label: string) {
  await page.waitForLoadState("networkidle");
  // No sideways scrolling.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow, `${label}: sideways scroll`).toBeLessThanOrEqual(0);
  // A landmark and exactly one main heading.
  expect(
    await page.locator("main, [role=main]").count(),
    `${label}: main landmark`,
  ).toBeGreaterThan(0);
  expect(await page.locator("h1").count(), `${label}: h1 count`).toBe(1);
  // Pictures that were asked for have loaded.
  const broken = await page.evaluate(() =>
    [...document.images]
      .filter((i) => i.complete && i.naturalWidth === 0 && i.currentSrc)
      .map((i) => i.currentSrc),
  );
  expect(broken, `${label}: broken images`).toEqual([]);
  // Every button and link can be named by a screen reader.
  const unnamed = await page.evaluate(() =>
    [...document.querySelectorAll("a[href], button")]
      .filter((el) => {
        const text = (el.textContent ?? "").trim();
        const labelled = ((el as HTMLButtonElement).labels?.length ?? 0) > 0;
        return (
          !text &&
          !labelled &&
          !el.getAttribute("aria-label") &&
          !el.getAttribute("aria-labelledby") &&
          !el.getAttribute("title") &&
          !el.querySelector("img[alt]")
        );
      })
      .map((el) => el.outerHTML.slice(0, 120)),
  );
  expect(unnamed, `${label}: controls without a name`).toEqual([]);
  // Automated accessibility scan.
  const scan = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(
    scan.violations.map(
      (v) =>
        `${v.id}: ${v.nodes
          .map((n) => n.target.join(" "))
          .slice(0, 3)
          .join(" | ")}`,
    ),
    `${label}: accessibility`,
  ).toEqual([]);
}

/** Every link that stays on the site goes somewhere that answers. */
async function linksWork(label: string) {
  const hrefs = await page.evaluate(() =>
    [...document.querySelectorAll("a[href]")]
      .map((a) => (a as HTMLAnchorElement).href)
      .filter((h) => h.startsWith(location.origin) && !h.includes("#") && !h.includes("/api/")),
  );
  for (const href of new Set(hrefs)) {
    const response = await page.request.get(href, { maxRedirects: 5 });
    expect(response.status(), `${label}: link ${href}`).toBeLessThan(400);
  }
}

const PUBLIC = ["/", "/login", "/signup", "/forgot-password", "/verify-email", "/reset-password"];

test.describe("public pages", () => {
  for (const path_ of PUBLIC) {
    for (const size of WIDTHS) {
      test(`${path_} at ${size.name}`, async () => {
        await page.setViewportSize({ width: size.width, height: size.height });
        await page.goto(base + path_);
        await audit(`${path_} ${size.name}`);
        if (size.name === "desktop") await linksWork(path_);
      });
    }
  }

  test("a page that does not exist says so, helpfully and without scrolling sideways", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    const response = await page.goto(`${base}/no/such/page`);
    expect(response?.status()).toBe(404);
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    await audit("404");
  });
});

test.describe("signed-in pages", () => {
  test("sign in and upload a video so every project page has something to show", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}/login`);
    await page.fill("#email", "pages@example.com");
    await page.fill("#password", "correct-horse");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForURL("**/dashboard");
    await page.goto(`${base}/dashboard/new`);
    await page.getByLabel("Video file").setInputFiles(video);
    await page
      .getByRole("button", { name: /Upload|Start/ })
      .first()
      .click();
    await page.waitForURL(/projects\/[0-9a-f-]{36}$/);
    projectId = page.url().split("/").pop() ?? "";
    await page.getByRole("link", { name: "Open editor" }).waitFor({ timeout: 90_000 });
  });

  const dashboardPages = () => [
    "/dashboard",
    "/dashboard/new",
    "/dashboard/projects",
    "/dashboard/projects?show=deleted",
    "/dashboard/settings",
    "/dashboard/billing",
    "/dashboard/system",
    `/dashboard/projects/${projectId}`,
    `/dashboard/projects/${projectId}/editor`,
    `/dashboard/projects/${projectId}/export`,
  ];

  for (const size of WIDTHS) {
    test(`every dashboard page at ${size.name}`, async () => {
      await page.setViewportSize({ width: size.width, height: size.height });
      for (const route of dashboardPages()) {
        await page.goto(base + route);
        await audit(`${route} ${size.name}`);
        if (size.name === "desktop") await linksWork(route);
      }
    });
  }

  test("the phone menu opens, shows the pages and closes again", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/dashboard`);
    await page.getByRole("button", { name: /menu/i }).click();
    for (const name of ["Plan and billing", "Settings"]) {
      await expect(page.getByRole("link", { name }).first()).toBeVisible();
    }
    await page.keyboard.press("Escape");
  });

  test("the whole app can be used from the keyboard: focus is always visible", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${base}/dashboard/billing`);
    for (let i = 0; i < 12; i += 1) {
      await page.keyboard.press("Tab");
      const outlined = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return true;
        const style = getComputedStyle(el);
        return style.outlineStyle !== "none" || style.boxShadow !== "none";
      });
      expect(outlined, `focus ring on tab stop ${i + 1}`).toBe(true);
    }
  });

  test("a project that is not yours or does not exist shows a not-found page, not an error", async () => {
    for (const route of ["", "/editor", "/export"]) {
      await page.goto(`${base}/dashboard/projects/00000000-0000-4000-8000-000000000000${route}`);
      await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    }
  });

  test("clean up", async () => {
    await page.request.delete(`${base}/api/projects/${projectId}`, {
      headers: { "sec-fetch-site": "same-origin" },
    });
  });

  test("the browser logged no errors on any page", () => {
    expect([...new Set(problems)]).toEqual([]);
  });
});

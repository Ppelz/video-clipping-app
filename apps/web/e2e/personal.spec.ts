/**
 * Personal installation: only listed addresses get in, and there is no billing.
 *
 * Needs a SECOND web server started with ALLOWED_EMAILS=me@example.com and BILLING_ENABLED=false
 * against the same sign-in stand-in, database and Redis as the main one, and its address in
 * PERSONAL_URL (see e2e/README.md). Skipped when PERSONAL_URL is not set, so the default run does
 * not need it. E2E_BASE_URL is the normal (open, billing on) server.
 */
import { expect, test } from "@playwright/test";

const personal = process.env.PERSONAL_URL;
const open = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const MINE = "me@example.com";
const OTHER = `visitor${Date.now()}@example.com`;

test.skip(!personal, "PERSONAL_URL is not set");
test.describe.configure({ mode: "serial" });

async function signIn(page: import("@playwright/test").Page, root: string, email: string) {
  await page.goto(`${root}/login`);
  await page.fill("#email", email);
  await page.fill("#password", "correct-horse");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

test("the listed address signs in and sees no billing", async ({ page }) => {
  await signIn(page, personal!, MINE);
  await page.waitForURL("**/dashboard");
  await expect(page.getByRole("link", { name: /billing/i })).toHaveCount(0);
  // The page streams, so its status line is already 200 when it turns out to be missing: check what is shown.
  await page.goto(`${personal}/dashboard/billing`);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  const me = await page.request.get(`${personal}/api/me`);
  expect(me.status()).toBe(200);
  const plan = await page.request.get(`${personal}/api/billing`);
  expect(plan.status()).toBe(404);
});

test("another address is refused at sign-in", async ({ page }) => {
  await signIn(page, personal!, OTHER);
  await expect(page.getByText(/installation is private/i)).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
});

test("sign-up is refused for another address", async ({ page }) => {
  await page.goto(`${personal}/signup`);
  await page.fill("#email", OTHER);
  await page.fill("#password", "correct-horse");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText(/installation is private/i)).toBeVisible();
});

test("a valid session for an address that is not listed is still refused by the server", async ({
  browser,
}) => {
  // Sign in on the open server, then carry that session over to the private one.
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await signIn(page, open, OTHER);
  await page.waitForURL("**/dashboard");
  expect((await page.request.get(`${open}/api/me`)).status()).toBe(200);

  expect((await ctx.request.get(`${personal}/api/me`)).status()).toBe(403);
  const projects = await ctx.request.post(`${personal}/api/projects`, {
    data: {},
    headers: { origin: personal! },
  });
  expect(projects.status()).toBe(403);
  expect(await projects.text()).toMatch(/private/i);
  await page.goto(`${personal}/dashboard`);
  await expect(page).toHaveURL(/\/login\?error=not_allowed/);
  await expect(page.getByText(/installation is private/i)).toBeVisible();
  await ctx.close();
});

test("the landing page shows no pricing", async ({ page }) => {
  await page.goto(personal!);
  await expect(page.locator("#pricing")).toHaveCount(0);
  await expect(page.getByRole("link", { name: /pricing/i })).toHaveCount(0);
});

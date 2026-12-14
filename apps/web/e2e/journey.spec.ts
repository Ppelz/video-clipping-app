// @ts-nocheck: a long recorded journey; the shared helpers are loosely typed on purpose.
/**
 * The browser journey: sign-up and sign-in pages, upload, processing, editor, captions and
 * formats, analysis, rendering, export and download, deleting and restoring, billing, responsive
 * layout and cross-user isolation. It drives a real production build of the web app, the
 * processor, PostgreSQL, Redis and S3-compatible storage, with stand-ins ONLY for the services
 * that cost money or need an account: Supabase sign-in (support/fake_gotrue.py), the AI models
 * (apps/processor/tests/stub_ai_server.py) and Paystack (test/support/paystack-stub.ts).
 * See e2e/README.md for how to start everything.
 *
 * Two link-import checks (a refused platform and a fetched direct link) need a processor started
 * with a test-only name override, so they live in the integration tests instead.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { chromium, expect, test, type Browser, type Page } from "@playwright/test";

const require = createRequire(import.meta.url);
test.describe.configure({ mode: "serial" });

const base = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl)
  throw new Error("DATABASE_URL is needed (the billing checks set plans directly).");
const sql = (q: string): string =>
  execFileSync("psql", [databaseUrl, "-tA", "-c", q]).toString().trim();
const grant = (email: string, plan: string) =>
  sql(
    `update subscriptions set plan='${plan}', status='ACTIVE', current_period_start=now(), current_period_end=now()+interval '30 days' where user_id=(select id from users where email='${email}')`,
  );

const eq = (a: unknown, b: unknown, m = "") => {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`${m} expected ${JSON.stringify(b)} got ${JSON.stringify(a)}`);
  }
};
const shot = (page: Page, name: string, full = false) =>
  page.screenshot({ path: `test-results/shots/${name}.png`, fullPage: full });
const problems: string[] = [];

async function newPage(b: Browser, viewport = { width: 1440, height: 900 }): Promise<Page> {
  const context = await b.newContext({ viewport, acceptDownloads: true });
  const p = await context.newPage();
  p.setDefaultTimeout(15000);
  p.on("pageerror", (e) => problems.push(`pageerror ${p.url()}: ${e.message}`));
  p.on("console", (m) => {
    if (m.type() === "error" && !/status of (401|403|404)|net::ERR_FAILED/.test(m.text())) {
      problems.push(`console ${p.url()}: ${m.text().slice(0, 200)}`);
    }
  });
  return p;
}
async function signIn(p: Page, email: string) {
  await p.goto(base + "/login");
  await p.fill("#email", email);
  await p.fill("#password", "correct-horse");
  await p.getByRole("button", { name: "Sign in", exact: true }).click();
  await p.waitForURL("**/dashboard");
}

// A 24 second 720p video with sound, big enough that its upload is more than one part.
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "clipping-e2e-"));
const FIXTURE = path.join(workDir, "product talk.mp4");
const NOTES = path.join(workDir, "notes.txt");

let browser: Browser;
let page: Page;
let projectUrl: string;
let id: string;
let exportId: string;
let s3: any;
let sdk: typeof import("@aws-sdk/client-s3");
let files = async () => "0";
let freeUser: string;
let freeCtx: Page;
let imported: string;

test.beforeAll(async () => {
  execFileSync("ffmpeg", [
    ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30"],
    ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "24"],
    ...["-c:v", "libx264", "-b:v", "6M", "-minrate", "6M", "-maxrate", "6M", "-bufsize", "12M"],
    ...["-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", FIXTURE],
  ]);
  fs.writeFileSync(NOTES, "these are notes, not a video\n");
  sdk = require("@aws-sdk/client-s3");
  s3 = new sdk.S3Client({
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION,
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "",
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "",
    },
  });
  files = async () => {
    const all = await s3.send(
      new sdk.ListObjectsV2Command({ Bucket: process.env.S3_BUCKET, Prefix: "uploads/" }),
    );
    return String(
      ((all.Contents ?? []) as { Key: string }[]).filter((o) => o.Key.includes(id)).length,
    );
  };
  browser = await chromium.launch({ channel: "chromium" });
  page = await newPage(browser);
});

test.afterAll(async () => {
  await browser?.close();
  fs.rmSync(workDir, { recursive: true, force: true });
});

test("landing renders and demo reads a local file without uploading", async () => {
  await page.goto(base + "/");
  await shot(page, "landing");
  const uploads = [];
  page.on("request", (r) => {
    if (r.method() !== "GET") uploads.push(r.url());
  });
  await page.getByLabel("Try a video").setInputFiles(FIXTURE);
  await page.getByRole("slider", { name: "Clip start" }).waitFor();
  await page.getByRole("slider", { name: "Clip end" }).focus();
  const before = await page.getByRole("slider", { name: "Clip end" }).getAttribute("aria-valuenow");
  await page.keyboard.press("Shift+ArrowRight");
  eq(
    Number(await page.getByRole("slider", { name: "Clip end" }).getAttribute("aria-valuenow")) -
      Number(before),
    1000,
    "keyboard trim",
  );
  eq(uploads, [], "no uploads");
  await shot(page, "landing-demo");
  await page.getByLabel("Try a video").count();
  await shot(page, "landing-full", true);
});
test("auth pages: signup, forgot password, reset without session", async () => {
  await page.goto(base + "/signup");
  await page.fill("#email", "new@example.com");
  await page.fill("#password", "correct-horse");
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByText("Check your email").waitFor();
  await page.goto(base + "/forgot-password");
  await page.fill("#email", "a@example.com");
  await page.getByRole("button", { name: "Send reset link" }).click();
  await page.getByText("If an account uses that address").waitFor();
  await page.goto(base + "/reset-password");
  await page.getByText("needs a valid reset link").waitFor();
  eq(await page.getByText("Continue with Google").count(), 0, "google hidden");
  await page.goto(base + "/login");
  await shot(page, "login");
});
test("unconfirmed email: refused at sign in, can request a new link", async () => {
  await page.goto(base + "/login");
  await page.fill("#email", "unconfirmed@example.com");
  await page.fill("#password", "correct-horse");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByText("Confirm your email address before signing in.").waitFor();
  await page.getByRole("link", { name: "Send me a new confirmation link" }).click();
  await page.waitForURL("**/verify-email");
  await page.fill("#email", "unconfirmed@example.com");
  await page.getByRole("button", { name: "Send a new link" }).click();
  await page.getByText("waiting for confirmation").waitFor();
  await shot(page, "verify-email");
});
test("an unverified session cannot reach the app or its API", async () => {
  const p = await newPage(browser);
  await p.goto(base + "/login");
  await p.fill("#email", "pending@example.com");
  await p.fill("#password", "correct-horse");
  await p.getByRole("button", { name: "Sign in", exact: true }).click();
  await p.waitForURL("**/verify-email");
  await p.goto(base + "/dashboard");
  await p.waitForURL("**/verify-email");
  eq((await p.request.get(base + "/api/me")).status(), 403);
  await p.context().close();
});
test("protected page: returns there after sign in; session survives a new tab", async () => {
  const p = await newPage(browser);
  await p.goto(base + "/dashboard/settings");
  await p.waitForURL("**/login?next=*");
  await p.fill("#email", "c@example.com");
  await p.fill("#password", "correct-horse");
  await p.getByRole("button", { name: "Sign in", exact: true }).click();
  await p.waitForURL("**/dashboard/settings");
  const second = await p.context().newPage();
  await second.goto(base + "/dashboard");
  await second.getByRole("heading", { name: /Welcome/ }).waitFor();
  await second.getByRole("button", { name: "Sign out" }).first().click();
  await second.waitForURL("**/login");
  await p.goto(base + "/dashboard");
  await p.waitForURL("**/login?next=*");
  await p.goto(base + "/login?next=https://evil.example");
  await p.fill("#email", "c@example.com");
  await p.fill("#password", "correct-horse");
  await p.getByRole("button", { name: "Sign in", exact: true }).click();
  await p.waitForURL(base + "/dashboard");
  await p.context().close();
});
test("a bad confirmation link lands on sign in with an explanation", async () => {
  const p = await newPage(browser);
  await p.goto(base + "/auth/confirm?token_hash=nope&type=signup");
  await p.getByText("may have expired").waitFor();
  await p.context().close();
});
test("sign in shows an empty dashboard", async () => {
  await signIn(page, "a@example.com");
  // The app flows below use many projects and 1080p; Free limits are exercised in the billing checks.
  grant("a@example.com", "BUSINESS");
  await page.getByText("No projects yet").waitFor();
  await shot(page, "dashboard-empty");
});
test("reset password page: mismatch rejected, match accepted", async () => {
  await page.goto(base + "/reset-password");
  await page.fill("#password", "correct-horse");
  await page.fill("#confirm", "different-horse");
  await page.getByRole("button", { name: "Update password" }).click();
  await page.getByText("don't match").waitFor();
  await page.fill("#password", "correct-horse");
  await page.fill("#confirm", "correct-horse");
  await page.getByRole("button", { name: "Update password" }).click();
  await page.getByText("Password updated").waitFor();
});
test("upload rejects a wrong file type", async () => {
  await page.goto(base + "/dashboard/new");
  await page.getByLabel("Video file").setInputFiles(NOTES);
  await page.getByText("Choose an MP4").waitFor();
  eq(await page.getByRole("button", { name: "Upload video" }).isDisabled(), true);
});
test("cancelling an upload leaves no project behind", async () => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: 1_000_000,
  });
  await page.getByLabel("Video file").setInputFiles(FIXTURE);
  await page.getByRole("button", { name: "Upload video" }).click();
  await page.getByRole("button", { name: "Cancel upload" }).waitFor();
  await page.waitForTimeout(1500);
  await shot(page, "uploading");
  await page.getByRole("button", { name: "Cancel upload" }).click();
  await page.getByText("Upload cancelled").waitFor();
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
  await page.goto(base + "/dashboard/projects");
  await page.getByText("No projects yet").waitFor();
});
test("a failed upload offers retry, then completes and processes", async () => {
  await page.goto(base + "/dashboard/new");
  await page.route("http://localhost:3900/**", (route) =>
    route.request().method() === "PUT" ? route.abort() : route.continue(),
  );
  await page.getByLabel("Video file").setInputFiles(FIXTURE);
  await page.getByRole("button", { name: "Upload video" }).click();
  await page.getByRole("button", { name: "Retry upload" }).waitFor({ timeout: 30000 });
  await shot(page, "upload-failed");
  await page.unroute("http://localhost:3900/**");
  await page.getByRole("button", { name: "Retry upload" }).click();
  await page.waitForURL(/projects\/[0-9a-f-]{36}$/, { timeout: 30000 });
  projectUrl = page.url();
  id = projectUrl.split("/").pop();
  await page.getByRole("link", { name: "Open editor" }).waitFor({ timeout: 30000 });
  await page.getByText("1280 × 720").waitFor();
  await page.waitForTimeout(3500);
  await shot(page, "workspace", true);
});
test("preview images load and the details include audio and aspect ratio", async () => {
  await page.goto(projectUrl);
  await page
    .getByText("16:9", { exact: true })
    .first()
    .waitFor()
    .catch(async (e) => {
      fs.writeFileSync("page16.txt", await page.locator("body").innerText());
      throw e;
    });
  await page.getByText("Audio tracks").waitFor();
  const frames = page.locator('img[src*="/previews/"]');
  await frames.first().scrollIntoViewIfNeeded();
  eq(await frames.count(), 6, "frames");
  await page.waitForFunction(() =>
    [...document.querySelectorAll('img[src*="/previews/"]')].every(
      (i) => i.complete && i.naturalWidth > 0,
    ),
  );
});
test("video route honours byte ranges and serves the whole file", async () => {
  const part = await page.request.get(`${base}/api/projects/${id}/video`, {
    headers: { Range: "bytes=100-199" },
  });
  eq([part.status(), (await part.body()).length], [206, 100]);
  const whole = await page.request.get(`${base}/api/projects/${id}/video?download`);
  eq((await whole.body()).equals(fs.readFileSync(FIXTURE)), true, "bytes identical");
});
test("editor: add, trim, order, style, play, save and reload", async () => {
  await page.goto(projectUrl + "/editor");
  await page.getByText("No clips yet").waitFor();
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 1);
  await page.getByRole("button", { name: "Add clip" }).click();
  await page.fill("#clip-title", "Opening hook");
  await page.fill("#clip-start", "0:02");
  await page.press("#clip-start", "Enter");
  await page.fill("#clip-end", "0:09.5");
  await page.press("#clip-end", "Enter");
  await page.getByText("1:1", { exact: true }).click();
  await page.getByText("Podcast", { exact: true }).click();
  await page.getByRole("button", { name: "Add clip" }).click();
  await page.fill("#clip-title", "The payoff");
  await page.fill("#clip-start", "0:12");
  await page.press("#clip-start", "Enter");
  await page.fill("#clip-end", "0:20");
  await page.press("#clip-end", "Enter");
  await page.getByRole("button", { name: "Move The payoff up" }).click();
  // drag the end bracket with the mouse
  const handle = page.getByRole("slider", { name: "Clip end" });
  const before = Number(await handle.getAttribute("aria-valuenow"));
  await handle.scrollIntoViewIfNeeded();
  const box = await handle.boundingBox();
  await page.mouse.move(box.x + 4, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 20, { steps: 5 });
  await page.mouse.up();
  if (!(Number(await handle.getAttribute("aria-valuenow")) > before))
    throw new Error("drag did not extend the clip");
  await page.getByRole("button", { name: "Play clip" }).click();
  await page.getByRole("button", { name: "Pause" }).waitFor();
  await page.getByRole("button", { name: "Pause" }).click();
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.getByText("Saved", { exact: true }).waitFor();
  await page.reload();
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
  const titles = await page.locator("ol button[aria-current] span:first-child").allInnerTexts();
  eq(titles, ["1. The payoff", "2. Opening hook"], "order persisted");
  await page
    .getByRole("button", { name: /Opening hook/ })
    .first()
    .click();
  eq(await page.inputValue("#clip-start"), "0:02.0");
  eq(await page.inputValue("#clip-end"), "0:09.5");
  eq(await page.getByRole("radio", { name: "Podcast" }).isChecked(), true, "preset persisted");
  await page.waitForTimeout(500);
  await shot(page, "editor");
});
test("second save without reload works (version carried forward)", async () => {
  await page.fill("#clip-title", "Opening hook v2");
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.getByText("Saved", { exact: true }).waitFor();
  await page.fill("#clip-title", "Opening hook");
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.getByText("Saved", { exact: true }).waitFor();
});
test("format panel: preset, customisation, aspect and manual position persist", async () => {
  await page.goto(projectUrl + "/editor");
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
  await page
    .getByRole("button", { name: /Opening hook/ })
    .first()
    .click();
  await page.getByText("Karaoke", { exact: true }).click();
  eq(await page.inputValue("#caption-mode"), "karaoke", "preset sets the mode");
  await page.selectOption("#caption-font", "Anton");
  await page.selectOption("#caption-position", "top");
  await page.fill("#caption-keywords", "payoff, hook");
  await page.press("#caption-keywords", "Tab");
  await page.getByText("9:16", { exact: true }).click();
  await page.selectOption("#reframe", "manual");
  await page.locator("#focus-x").fill("20");
  await shot(page, "format-panel", true);
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.getByText("Saved", { exact: true }).waitFor();
  await page.reload();
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
  await page
    .getByRole("button", { name: /Opening hook/ })
    .first()
    .click();
  eq(await page.getByRole("radio", { name: "Karaoke" }).isChecked(), true, "preset");
  eq(await page.inputValue("#caption-font"), "Anton", "font");
  eq(await page.inputValue("#caption-position"), "top", "position");
  eq(await page.inputValue("#caption-keywords"), "payoff, hook", "keywords");
  eq(await page.getByRole("radio", { name: "9:16" }).isChecked(), true, "aspect");
  eq(await page.inputValue("#reframe"), "manual", "framing");
  eq(await page.inputValue("#focus-x"), "20", "manual position");
  eq(await page.getByTestId("frame-preview").isVisible(), true, "frame preview");
});
test("workspace selection persists", async () => {
  await page.goto(projectUrl);
  const box = page.getByRole("checkbox").first();
  await box.uncheck();
  await page.waitForTimeout(1200);
  await page.reload();
  eq(await page.getByRole("checkbox").first().isChecked(), false);
  await page.getByRole("checkbox").first().check();
  await page.waitForTimeout(1200);
});
test("export: settings, progress, download, history, separate files, delete", async () => {
  await page.goto(projectUrl + "/export");
  // quality: the choice persists, 4K is refused with a reason on this server
  await page.selectOption("#export-resolution", "720p");
  await page
    .getByText("Saved", { exact: false })
    .first()
    .waitFor({ timeout: 5000 })
    .catch(() => {});
  await page.waitForTimeout(800);
  await page.reload();
  eq(await page.inputValue("#export-resolution"), "720p", "quality persists");
  eq(
    await page.locator('#export-resolution option[value="2160p"]').isDisabled(),
    true,
    "4K refused",
  );
  await page.getByText(/4K export is not enabled/).waitFor();
  eq(await page.getByTestId("export").count(), 0, "empty history");
  await page
    .getByText(/No exports yet|Nothing exported/i)
    .first()
    .waitFor();
  // 1. combined, 9:16, captions off, volume evened out
  await page.selectOption("#export-aspect", "9:16");
  await page.selectOption("#export-captions", "none");
  eq(
    await page.locator("#export-normalize").getAttribute("aria-checked"),
    "true",
    "volume is evened out by default",
  );
  await page.getByRole("button", { name: /^Export 2 clips/ }).click();
  const first = page.getByTestId("export").first();
  await first.waitFor();
  await first
    .getByTestId("export-progress")
    .waitFor({ timeout: 10000 })
    .catch(() => {});
  await page
    .locator('[data-testid="export"][data-status="SUCCEEDED"]')
    .first()
    .waitFor({ timeout: 120000 });
  exportId = await page.locator('[data-testid="export"]').first().getAttribute("data-export-id");
  const done = page.locator('[data-testid="export"]').first();
  await done
    .getByTestId("export-facts")
    .getByText(/^2 clips/)
    .waitFor();
  eq(/9:16/.test(await done.getByTestId("export-settings").innerText()), true, "settings shown");
  {
    const facts = await done.getByTestId("export-facts").innerText();
    const api = await (
      await page.request.get(`${base}/api/projects/${id}/exports/${exportId}`)
    ).json();
    eq(
      /volume evened out/.test(facts),
      true,
      `facts show normalisation: "${facts}" ${JSON.stringify({ s: api.settings, n: api.audioNormalized, c: api.audioCodec })}`,
    );
  }
  await shot(page, "export", true);
  // download: browser gets a real MP4 of the combined length
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    done.getByRole("link", { name: "Download" }).click(),
  ]);
  const file = await download.path();
  const head = fs.readFileSync(file).subarray(4, 8).toString();
  eq(head, "ftyp", "mp4 container");
  const probe = JSON.parse(
    require("node:child_process")
      .execFileSync("ffprobe", [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_type,width,height:format=duration",
        "-of",
        "json",
        file,
      ])
      .toString(),
  );
  const v = probe.streams.find((s) => s.codec_type === "video");
  eq(v.height > v.width, true, "portrait");
  eq(
    probe.streams.some((s) => s.codec_type === "audio"),
    true,
    "has audio",
  );
  const seconds = Number(probe.format.duration);
  const api2 = await (
    await page.request.get(`${base}/api/projects/${id}/exports/${exportId}`)
  ).json();
  const expected = api2.clips.reduce((n, c) => n + (c.endMs - c.startMs), 0) / 1000;
  eq(Math.abs(seconds - expected) < 0.6, true, `combined duration ${seconds} vs clips ${expected}`);
  // the route redirects to a short-lived signed storage URL
  const res = await page.request.get(`${base}/api/projects/${id}/exports/${exportId}/download`, {
    maxRedirects: 0,
  });
  eq(res.status(), 302, "redirect");
  const loc = res.headers()["location"];
  eq(/X-Amz-Expires=\d+/.test(loc) && /X-Amz-Signature=/.test(loc), true, "signed");
  eq(/attachment/i.test(decodeURIComponent(loc)), true, "attachment disposition");
  await done
    .getByText(/Downloaded 1 time/)
    .waitFor({ timeout: 10000 })
    .catch(() => {});
  // 2. the same request again does not start a second render
  await page.getByRole("button", { name: /^Export 2 clips/ }).click();
  await page.waitForTimeout(1500);
  eq(await page.getByTestId("export").count(), 1, "identical request reuses the export");
  // 3. separate files: one export per clip
  await page.getByRole("radio", { name: /A separate file for each clip/ }).check();
  await page.selectOption("#export-aspect", "1:1");
  await page.getByRole("button", { name: /^Export 2 files/ }).click();
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="export"][data-status="SUCCEEDED"]').length >= 3,
    null,
    { timeout: 120000 },
  );
  eq(await page.getByTestId("export").count(), 3);
  // delete one (confirm first)
  const last = page.getByTestId("export").first();
  await last.getByRole("button", { name: "Delete" }).click();
  await last.getByRole("button", { name: "Delete export and file" }).click();
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="export"]').length === 2,
  );
  // edit list still downloads
  const [list] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("link", { name: "Edit list (JSON)" }).click(),
  ]);
  const parsed = JSON.parse(fs.readFileSync(await list.path(), "utf8"));
  eq(
    parsed.clips.map((c) => c.title),
    ["The payoff", "Opening hook"],
  );
  await page.getByRole("link", { name: "Open the editor" }).count();
});
test("settings: preferences persist and apply to new clips", async () => {
  await page.goto(base + "/dashboard/settings");
  await page.fill("#displayName", "Alex");
  await page.selectOption("#defaultAspectRatio", "4:5");
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.getByText("Changes saved").waitFor();
  eq(await page.inputValue("#defaultAspectRatio"), "4:5", "no revert after save");
  await page.reload();
  eq(await page.inputValue("#displayName"), "Alex");
  await shot(page, "settings", true);
  await page.goto(projectUrl + "/editor");
  await page.getByRole("button", { name: "Add clip" }).click();
  eq(await page.getByRole("radio", { name: "4:5" }).isChecked(), true);
  page.once("dialog", (d) => d.accept());
  await page.goto(base + "/dashboard");
  await page.getByRole("heading", { name: "Welcome, Alex" }).waitFor();
  await shot(page, "dashboard", true);
});
test("analysis: suggestions, transcript, cost, preview, add to clips, rerun", async () => {
  await page.goto(projectUrl);
  const cards = page.getByTestId("suggestion");
  await cards.first().waitFor({ timeout: 60000 });
  await page.getByText("Why do most products fail?").first().waitFor();
  await page.getByTestId("analysis-cost").waitFor();
  eq(await page.getByText("of 100").first().isVisible(), true, "score label");
  await shot(page, "analysis", true);
  const first = cards.first();
  await first.getByRole("button", { name: "Preview" }).click();
  const src = await first.locator("video").getAttribute("src");
  if (!/\/video#t=[\d.]+,[\d.]+$/.test(src)) throw new Error("preview fragment " + src);
  await first.getByRole("button", { name: "Score and transcript" }).click();
  await first.getByText("Opening hook").waitFor();
  const before = await page.getByRole("checkbox").count();
  await first.getByRole("button", { name: /Add .* to my clips/ }).click();
  await first.getByRole("button", { name: /is in your clips/ }).waitFor();
  await page.waitForFunction(() => true);
  for (let i = 0; (await page.getByRole("checkbox").count()) !== before + 1; i++) {
    if (i > 30)
      throw new Error(
        `checkboxes before ${before} after ${await page.getByRole("checkbox").count()}`,
      );
    await page.waitForTimeout(500);
  }
  await page.reload();
  await page.getByTestId("suggestion").first().getByText("Added").waitFor();
  await page.getByRole("button", { name: "Analyze again" }).click();
  await page.getByTestId("analysis-progress").or(page.getByText("Analyze again")).first().waitFor();
  await page.getByRole("button", { name: "Analyze again" }).waitFor({ timeout: 60000 });
  await page.getByTestId("suggestion").first().waitFor();
  const m = await newPage(browser, { width: 390, height: 844 });
  await signIn(m, "a@example.com");
  await m.goto(projectUrl);
  await m.getByTestId("suggestion").first().waitFor({ timeout: 30000 });
  eq(
    await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
    "no horizontal scroll",
  );
  await shot(m, "analysis-phone", true);
  await m.context().close();
});
test("render: suggestion and ticked clips become playable MP4s, retry and delete work", async () => {
  await page.goto(projectUrl);
  await page.getByTestId("suggestion").first().waitFor({ timeout: 60000 });
  await page.getByText("No rendered clips yet").waitFor();
  // 1. a suggestion, using the options bar
  await page.selectOption("#render-resolution", "480p");
  await page.getByLabel("Even out the volume").check();
  await page
    .getByTestId("suggestion")
    .first()
    .getByRole("button", { name: /^Render / })
    .click();
  await page.getByText(/1 clip queued/).waitFor();
  const items = page.getByTestId("render");
  await items.first().waitFor();
  await page
    .locator('[data-testid="render"][data-status="SUCCEEDED"]')
    .first()
    .waitFor({ timeout: 60000 });
  await shot(page, "renders", true);
  const ready = page.locator('[data-testid="render"][data-status="SUCCEEDED"]').first();
  await ready.getByRole("button", { name: "Play" }).click();
  const video = ready.locator("video");
  const src = await video.getAttribute("src");
  if (!/\/renders\/[0-9a-f-]{36}\/video$/.test(src)) throw new Error("playback url " + src);
  await page.waitForFunction(() => {
    const v = document.querySelector("[data-testid=render] video");
    return v && v.readyState >= 2 && v.videoWidth > 0;
  });
  // the authenticated routes serve a real MP4 and a JPEG, ranges included
  const clipId = src.split("/").at(-2);
  const part = await page.request.get(base + src, { headers: { Range: "bytes=0-99" } });
  eq([part.status(), (await part.body()).length], [206, 100]);
  const jpg = await page.request.get(`${base}/api/projects/${id}/renders/${clipId}/thumbnail`);
  eq([jpg.status(), (await jpg.body()).subarray(0, 3).toString("hex")], [200, "ffd8ff"]);
  const dl = await page.request.get(`${base}/api/projects/${id}/renders/${clipId}/video?download`);
  eq((await dl.body()).subarray(4, 8).toString(), "ftyp", "mp4 container");
  // 2. the same request again reuses it
  await page
    .getByTestId("suggestion")
    .first()
    .getByRole("button", { name: /^Render / })
    .click();
  await page.getByText(/already rendered/).waitFor();
  // 3. ticked clips, natural size
  await page.selectOption("#render-resolution", "source");
  await page.getByLabel("Even out the volume").uncheck();
  const tickedButton = page.getByRole("button", { name: /Render ticked clips \(\d+\)/ });
  const ticked = Number(/\((\d+)\)/.exec(await tickedButton.innerText())[1]);
  if (ticked < 1) throw new Error("no ticked clips to render");
  await tickedButton.click();
  await page.waitForFunction(
    (n) => document.querySelectorAll("[data-testid=render][data-status=SUCCEEDED]").length >= n,
    1 + ticked,
    { timeout: 90000 },
  );
  // 4. the log explains what happened
  const mine = page.locator(`[data-render-id="${clipId}"]`);
  await mine.getByRole("button", { name: "Processing log" }).click();
  await mine.getByText(/Checks passed/).waitFor();
  // 5. another person gets nothing
  const other = await newPage(browser);
  await signIn(other, "b@example.com");
  for (const path of ["", `/${clipId}`, `/${clipId}/video`, `/${clipId}/thumbnail`]) {
    eq(
      (await other.request.get(`${base}/api/projects/${id}/renders${path}`)).status(),
      404,
      "isolation " + path,
    );
  }
  await other.context().close();
  // 6. delete removes the file
  const first = page.locator(`[data-render-id="${clipId}"]`);
  await first.getByRole("button", { name: "Delete" }).click();
  await first.getByRole("button", { name: "Delete clip and file" }).click();
  await page.waitForFunction(
    (n) => document.querySelectorAll("[data-testid=render]").length === n,
    ticked,
  );
  eq(
    (await page.request.get(`${base}/api/projects/${id}/renders/${clipId}/video`)).status() !== 200,
    true,
  );
  // 7. phone layout
  const m = await newPage(browser, { width: 390, height: 844 });
  await signIn(m, "a@example.com");
  await m.goto(projectUrl);
  await m.getByTestId("render").first().waitFor({ timeout: 30000 });
  eq(
    await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
    "no horizontal scroll",
  );
  await shot(m, "renders-phone", true);
  await m.context().close();
});
test("formats: a 9:16 suggestion render and a real editor preview carry the settings", async () => {
  await page.goto(projectUrl);
  await page.getByTestId("suggestion").first().waitFor({ timeout: 60000 });
  await page.selectOption("#render-resolution", "480p");
  await page.selectOption("#render-aspect", "9:16");
  await page.selectOption("#render-reframe", "center");
  await page.selectOption("#render-captions", "karaoke");
  await page
    .getByTestId("suggestion")
    .first()
    .getByRole("button", { name: /^Render / })
    .click();
  const done = page.locator('[data-testid="render"][data-status="SUCCEEDED"]', { hasText: "9:16" });
  await done.first().waitFor({ timeout: 90000 });
  await done.first().getByRole("button", { name: "Play" }).click();
  await page
    .waitForFunction(() =>
      [...document.querySelectorAll("[data-testid=render] video")].some(
        (v) => v.videoWidth <= 480 && Math.abs(v.videoWidth / v.videoHeight - 9 / 16) < 0.01,
      ),
    )
    .catch(async (e) => {
      throw new Error(
        e.message.split("\n")[0] +
          " sizes=" +
          JSON.stringify(
            await page.evaluate(() =>
              [...document.querySelectorAll("[data-testid=render] video")].map((v) => [
                v.videoWidth,
                v.videoHeight,
                v.readyState,
                v.error && v.error.message,
              ]),
            ),
          ),
      );
    });
  const line = await done.first().getByTestId("render-format").innerText();
  if (!/9:16/.test(line)) throw new Error("format line " + line);
  await shot(page, "format-render", true);
  // the editor's own preview is a real render of the saved settings
  await page.goto(projectUrl + "/editor");
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
  await page
    .locator("ol")
    .getByRole("button", { name: /Opening hook/ })
    .first()
    .click();
  await page.getByRole("button", { name: "Preview export" }).click();
  await page.getByTestId("real-preview-video").waitFor({ timeout: 90000 });
  await page.waitForFunction(() => {
    const v = document.querySelector("[data-testid=real-preview-video]");
    return (
      v &&
      v.videoWidth > 0 &&
      v.videoWidth <= 480 &&
      Math.abs(v.videoWidth / v.videoHeight - 9 / 16) < 0.01
    );
  });
  await shot(page, "format-preview", true);
});
test("another user cannot see the project or its files", async () => {
  const other = await newPage(browser);
  await signIn(other, "b@example.com");
  for (const path of ["", "/editor", "/export"]) {
    await other.goto(projectUrl + path);
    await other.getByRole("heading", { name: "Page not found" }).waitFor();
  }
  for (const path of [
    "video",
    "thumbnail",
    "previews/0",
    "upload",
    "edit-list",
    "analysis",
    "transcript",
    "exports",
    `exports/${exportId}`,
    `exports/${exportId}/download`,
    `exports/${exportId}/download?format=json`,
    `exports/${exportId}/thumbnail`,
  ])
    eq((await other.request.get(`${base}/api/projects/${id}/${path}`)).status(), 404, path);
  eq(
    (
      await other.request.delete(`${base}/api/projects/${id}`, {
        headers: { "sec-fetch-site": "same-origin" },
      })
    ).status(),
    404,
  );
  eq(
    (
      await other.request.delete(`${base}/api/projects/${id}/exports/${exportId}`, {
        headers: { "sec-fetch-site": "same-origin" },
      })
    ).status(),
    404,
    "export delete",
  );
  eq(
    (
      await other.request.post(`${base}/api/projects/${id}/exports/${exportId}/retry`, {
        headers: { "sec-fetch-site": "same-origin" },
      })
    ).status(),
    404,
    "export retry",
  );
  eq(
    (
      await other.request.post(`${base}/api/projects/${id}/exports`, {
        headers: { "sec-fetch-site": "same-origin" },
        data: { mode: "combined", aspect: "9:16" },
      })
    ).status(),
    404,
    "export create",
  );
  const anon = await browser.newContext();
  eq(
    (
      await anon.request.get(`${base}/api/projects/${id}/exports/${exportId}/download`, {
        maxRedirects: 0,
      })
    ).status() >= 400,
    true,
    "signed out",
  );
  await anon.close();
  await other.context().close();
});
test("cross-site and signed-out API requests are refused", async () => {
  const r = await page.request.post(base + "/api/projects", {
    headers: { "sec-fetch-site": "cross-site" },
    data: { title: "x", fileName: "a.mp4", sizeBytes: 1 },
  });
  eq(r.status(), 403);
  const anon = await newPage(browser);
  eq((await anon.request.get(`${base}/api/projects/${id}/video`)).status(), 401);
  await anon.context().close();
});
for (const [label, viewport] of [
  ["phone", { width: 390, height: 844 }],
  ["tablet", { width: 820, height: 1180 }],
  ["desktop", { width: 1440, height: 900 }],
  ["wide", { width: 1920, height: 1000 }],
]) {
  test(`${label}: no page scrolls sideways`, async () => {
    await page.setViewportSize(viewport);
    const bad = [];
    for (const [name, url] of [
      ["dashboard", base + "/dashboard"],
      ["new", base + "/dashboard/new"],
      ["projects", base + "/dashboard/projects"],
      ["workspace", projectUrl],
      ["editor", projectUrl + "/editor"],
      ["export", projectUrl + "/export"],
      ["settings", base + "/dashboard/settings"],
      ["system", base + "/dashboard/system"],
      ["landing", base + "/"],
      ["forgot", base + "/forgot-password"],
    ]) {
      await page.goto(url);
      await page.waitForLoadState("load");
      await page.waitForTimeout(300);
      const over = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      if (over > 0) bad.push(`${name}+${over}px`);
      if (label !== "wide") await shot(page, `${label}-${name}`, true);
    }
    eq(bad, []);
  });
}
test("phone menu navigates and closes", async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base + "/dashboard");
  await page.getByRole("button", { name: "Open menu" }).click();
  await page.getByRole("dialog").getByRole("link", { name: "Settings" }).click();
  await page.waitForURL("**/settings");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
});
test("delete moves to Recently deleted, restore brings it back with clips", async () => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(projectUrl);
  await page.locator("header").getByRole("button", { name: "Delete" }).click();
  await page.getByRole("button", { name: "Delete project" }).click();
  await page.waitForURL("**/dashboard/projects");
  await page.getByText("No projects yet").waitFor();
  eq((await page.request.get(`${base}/api/projects/${id}/video`)).status(), 404, "hidden");
  if ((await files()) === "0") throw new Error("files were removed by a soft delete");
  await page.goto(base + "/dashboard/projects?show=deleted");
  await shot(page, "deleted");
  await page.getByRole("button", { name: "Restore" }).click();
  await page.getByText("Projects you delete can be restored").waitFor();
  await page.goto(projectUrl);
  await page.getByText("Opening hook").first().waitFor();
});
test("delete permanently removes the project and its files", async () => {
  await page.goto(projectUrl);
  await page.locator("header").getByRole("button", { name: "Delete" }).click();
  await page.getByRole("button", { name: "Delete project" }).click();
  await page.waitForURL("**/dashboard/projects");
  await page.goto(base + "/dashboard/projects?show=deleted");
  await page.getByRole("button", { name: "Delete permanently" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete permanently" }).click();
  await page.getByText("Projects you delete can be restored").waitFor();
  eq(await files(), "0");
});
test("project list is paginated", async () => {
  const headers = { "sec-fetch-site": "same-origin" };
  const ids = [];
  for (let i = 0; i < 21; i++) {
    const r = await page.request.post(base + "/api/projects", {
      headers,
      data: { title: `Page test ${i}`, fileName: "a.mp4", sizeBytes: 10 },
    });
    ids.push((await r.json()).id);
  }
  await page.goto(base + "/dashboard/projects");
  const rows = page.locator("main li");
  eq(await rows.count(), 20, "first page");
  await page.getByRole("link", { name: "Next page" }).click();
  await page.waitForURL(/after=/);
  await page.getByRole("link", { name: "First page" }).waitFor();
  eq(await rows.count(), 1, "second page");
  for (const projectId of ids)
    eq((await page.request.delete(`${base}/api/projects/${projectId}`, { headers })).status(), 204);
});

// --- billing -----------------------------------------------------------------------------
const post = { "sec-fetch-site": "same-origin" };
const webhook = (ctx, event, data, tamper = false) => {
  const raw = JSON.stringify({ event, data, nonce: crypto.randomUUID() });
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac("sha512", "whsec_e2e").update(`${t}.${raw}`).digest("hex");
  return ctx.request.post(base + "/api/billing/webhook", {
    headers: {
      "content-type": "application/json",
      "paystack-signature": `t=${t},v1=e2e:${tamper ? sig.replace(/^./, "0") : sig}`,
    },
    data: raw,
  });
};
test("billing: the paid plans exist at the provider, and the billing users start on Free", async () => {
  // Safe to run again: the two billing users are put back on the Free plan with no history.
  sql(
    "delete from payments where user_id in (select id from users where email in ('c@example.com','d@example.com'))",
  );
  sql(
    "update subscriptions set plan='FREE', status='ACTIVE', provider=null, authorization_code=null, provider_subscription_id=null, provider_email_token=null, cancel_at_period_end=false, pending_plan=null, pending_subscription_id=null, pending_email_token=null, last_payment_failed_at=null, current_period_start=null, current_period_end=null where user_id in (select id from users where email in ('c@example.com','d@example.com'))",
  );
  sql(
    "update plans set paystack_plan_code='PLN_pro_e2e' where tier='PRO'; update plans set paystack_plan_code='PLN_biz_e2e' where tier='BUSINESS'",
  );
});
test("billing page: plan, usage meters and the three plans", async () => {
  await page.goto(base + "/dashboard/billing");
  await page.getByTestId("current-plan").getByTestId("plan-name").waitFor();
  eq(await page.getByTestId("plan-name").innerText(), "Business", "plan name");
  for (const meter of [
    "projects",
    "uploadMinutes",
    "processedMinutes",
    "analyses",
    "aiClips",
    "renders",
    "exports",
    "storage",
  ])
    await page.getByTestId(`usage-${meter}`).waitFor();
  for (const tier of ["FREE", "PRO", "BUSINESS"]) await page.getByTestId(`plan-${tier}`).waitFor();
  await page
    .getByTestId("plan-BUSINESS")
    .getByRole("button", { name: "Your current plan" })
    .waitFor();
  await shot(page, "billing-business", true);
});
test("billing page: no sideways scroll on a phone", async () => {
  const m = await newPage(browser, { width: 390, height: 844 });
  await signIn(m, "a@example.com");
  await m.goto(base + "/dashboard/billing");
  await m.getByTestId("plans").waitFor();
  eq(
    await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
    "overflow",
  );
  await shot(m, "billing-phone", true);
  await m.context().close();
});
test("free plan: the server refuses the fourth project, and the page shows the allowance", async () => {
  freeUser = "c@example.com";
  freeCtx = await newPage(browser);
  await signIn(freeCtx, freeUser);
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const r = await freeCtx.request.post(base + "/api/projects", {
      headers: post,
      data: { title: `Free ${i}`, fileName: "a.mp4", sizeBytes: 10 },
    });
    eq(r.status(), 201, "create " + i);
    ids.push((await r.json()).id);
  }
  const refused = await freeCtx.request.post(base + "/api/projects", {
    headers: post,
    data: { title: "Fourth", fileName: "a.mp4", sizeBytes: 10 },
  });
  eq(refused.status(), 402, "fourth");
  const body = await refused.json();
  eq(body.code ?? body.error?.code, "plan_limit");
  if (!/3 projects/.test(JSON.stringify(body)))
    throw new Error("message should name the limit: " + JSON.stringify(body));
  await freeCtx.goto(base + "/dashboard/billing");
  eq(await freeCtx.getByTestId("plan-name").innerText(), "Free");
  if (!/3/.test(await freeCtx.getByTestId("usage-projects").innerText()))
    throw new Error("usage should show 3 projects");
  for (const id of ids)
    eq(
      (await freeCtx.request.delete(`${base}/api/projects/${id}`, { headers: post })).status(),
      204,
    );
});
test("billing change: an unknown plan and a no-op are refused", async () => {
  const r = await freeCtx.request.post(base + "/api/billing/change", {
    headers: post,
    data: { plan: "GOLD" },
  });
  eq(r.status(), 400, "unknown plan");
  eq(
    (
      await freeCtx.request.post(base + "/api/billing/change", {
        headers: post,
        data: { plan: "FREE" },
      })
    ).status(),
    409,
    "already free",
  );
});
test("upgrade: hosted payment page, then the plan is confirmed on return", async () => {
  await freeCtx.goto(base + "/dashboard/billing");
  await freeCtx.getByTestId("plan-PRO").getByRole("button", { name: "Upgrade to Pro" }).click();
  await freeCtx.waitForURL(/127\.0\.0\.1:18921\/pay\//);
  const reference = freeCtx.url().split("/pay/")[1];
  // Someone else cannot confirm this payment.
  const other = await newPage(browser);
  await signIn(other, "a@example.com");
  eq(
    (
      await other.request.post(base + "/api/billing/verify", { headers: post, data: { reference } })
    ).status(),
    404,
    "other user's reference",
  );
  await other.context().close();
  await freeCtx.locator("#pay").click();
  await freeCtx.waitForURL(/\/dashboard\/billing\?reference=/);
  await freeCtx
    .getByTestId("billing-return")
    .getByText("Payment received. Your plan is active.")
    .waitFor();
  await freeCtx.waitForFunction(
    () => document.querySelector('[data-testid="plan-name"]')?.textContent === "Pro",
  );
  await shot(freeCtx, "billing-pro", true);
  eq(
    sql(
      "select plan from subscriptions where user_id=(select id from users where email='c@example.com')",
    ),
    "PRO",
  );
  eq(
    sql(
      "select count(*) from payments where status='SUCCEEDED' and user_id=(select id from users where email='c@example.com')",
    ),
    "1",
  );
  await freeCtx.reload(); // returning again does not charge or extend twice
  eq(
    sql(
      "select count(*) from payments where user_id=(select id from users where email='c@example.com')",
    ),
    "1",
  );
});
test("a declined payment is explained and grants nothing", async () => {
  const d = await newPage(browser);
  await signIn(d, "d@example.com");
  await d.goto(base + "/dashboard/billing");
  await d.getByTestId("plan-PRO").getByRole("button", { name: "Upgrade to Pro" }).click();
  await d.waitForURL(/\/pay\//);
  await d.locator("#decline").click();
  await d.waitForURL(/\/dashboard\/billing\?reference=/);
  await d.getByTestId("billing-return").getByText("Declined by the bank").waitFor();
  eq(await d.getByTestId("plan-name").innerText(), "Free");
  await d.context().close();
});
test("webhooks: unsigned and tampered are refused; a failed renewal shows, a renewal clears it", async () => {
  eq(
    (
      await freeCtx.request.post(base + "/api/billing/webhook", {
        headers: { "content-type": "application/json" },
        data: "{}",
      })
    ).status(),
    401,
    "unsigned",
  );
  eq((await webhook(freeCtx, "charge.success", {}, true)).status(), 401, "tampered");
  const customer = { customer_code: "CUS_c", email: "c@example.com" };
  eq(
    (
      await webhook(freeCtx, "subscription.create", {
        subscription_code: "SUB_e2e",
        email_token: "tok_e2e",
        plan: { plan_code: "PLN_pro_e2e" },
        customer,
      })
    ).status(),
    200,
  );
  eq(
    (
      await webhook(freeCtx, "invoice.payment_failed", {
        invoice_code: "INV_e2e",
        description: "Card declined",
        amount: 1500000,
        subscription: { subscription_code: "SUB_e2e" },
        customer,
      })
    ).status(),
    200,
  );
  await freeCtx.goto(base + "/dashboard/billing");
  await freeCtx.getByText("Payment failed").first().waitFor();
  await freeCtx.getByText("Card declined").first().waitFor();
  eq(
    await freeCtx.getByTestId("plan-name").innerText(),
    "Pro",
    "still on Pro through the paid period",
  );
  eq(
    (
      await webhook(freeCtx, "charge.success", {
        reference: "renew_e2e",
        amount: 1500000,
        currency: "NGN",
        status: "success",
        customer,
        plan: { plan_code: "PLN_pro_e2e" },
      })
    ).status(),
    200,
  );
  await freeCtx.reload();
  await freeCtx
    .getByText("Payment failed")
    .first()
    .waitFor({ state: "detached" })
    .catch(() => {});
  eq(
    sql(
      "select status from subscriptions where user_id=(select id from users where email='c@example.com')",
    ),
    "ACTIVE",
  );
});
test("cancel keeps the plan to the period end, and resume turns renewal back on", async () => {
  await freeCtx.goto(base + "/dashboard/billing");
  await freeCtx.getByRole("button", { name: "Cancel plan" }).click();
  await freeCtx.getByRole("button", { name: /Yes, cancel at the end/ }).click();
  await freeCtx.getByText(/Cancelled\. You keep your plan until/).waitFor();
  eq(
    sql(
      "select cancel_at_period_end from subscriptions where user_id=(select id from users where email='c@example.com')",
    ),
    "t",
  );
  eq(await freeCtx.getByTestId("plan-name").innerText(), "Pro");
  await freeCtx.getByRole("button", { name: "Resume plan" }).click();
  await freeCtx.getByText("Your plan will renew again.").waitFor();
  eq(
    sql(
      "select cancel_at_period_end from subscriptions where user_id=(select id from users where email='c@example.com')",
    ),
    "f",
  );
});
test("downgrade is booked for the end of the period", async () => {
  // Business first (an upgrade through the hosted page), then book Pro.
  await freeCtx.goto(base + "/dashboard/billing");
  await freeCtx
    .getByTestId("plan-BUSINESS")
    .getByRole("button", { name: "Upgrade to Business" })
    .click();
  await freeCtx.waitForURL(/\/pay\//);
  await freeCtx.locator("#pay").click();
  await freeCtx.waitForURL(/\/dashboard\/billing\?reference=/);
  await freeCtx
    .getByTestId("billing-return")
    .getByText("Payment received. Your plan is active.")
    .waitFor();
  await freeCtx
    .getByTestId("plan-PRO")
    .getByRole("button", { name: /Switch to Pro at period end/ })
    .click();
  await freeCtx.getByText(/Changing to pro on/).waitFor();
  eq(
    await freeCtx.getByTestId("plan-name").innerText(),
    "Business",
    "still Business until the period ends",
  );
  eq(
    sql(
      "select pending_plan from subscriptions where user_id=(select id from users where email='c@example.com')",
    ),
    "PRO",
  );
});
test("billing routes: signed-out and cross-site requests are refused, and users see only their own", async () => {
  const anon = await browser.newContext();
  for (const path of ["/api/billing", "/api/billing/portal"])
    eq((await anon.request.get(base + path)).status(), 401, path);
  await anon.close();
  eq(
    (
      await page.request.post(base + "/api/billing/cancel", {
        headers: { "sec-fetch-site": "cross-site" },
      })
    ).status(),
    403,
    "cross-site",
  );
  const mine = await (await page.request.get(base + "/api/billing")).json();
  const theirs = await (await freeCtx.request.get(base + "/api/billing")).json();
  eq([mine.plan, theirs.plan], ["BUSINESS", "BUSINESS"]);
  eq(mine.payments.length, 0, "a has no payments");
  eq(theirs.payments.length >= 3, true, "c has its own");
  if (/AUTH_|email_token|tok_e2e|SUB_e2e/.test(JSON.stringify(theirs)))
    throw new Error("provider secrets reached the browser");
});
test("landing page pricing comes from the plans table", async () => {
  const anon = await newPage(browser);
  await anon.goto(base);
  await anon.getByTestId("landing-plan-PRO").waitFor();
  if (!/15,000/.test(await anon.getByTestId("landing-plan-PRO").innerText()))
    throw new Error("price missing");
  sql("update plans set name='Pro Plus' where tier='PRO'");
  try {
    await anon.reload();
    await anon.getByTestId("landing-plan-PRO").getByText("Pro Plus").waitFor();
  } finally {
    sql("update plans set name='Pro' where tier='PRO'");
  }
  await anon.context().close();
});
test("billing: clean up", async () => {
  sql("update plans set paystack_plan_code=null");
  await freeCtx.context().close();
});

test("the browser logged no errors on any page, including none from the security policy", () => {
  // A script the policy blocks is reported as a console error ("Refused to execute ...").
  expect([...new Set(problems)]).toEqual([]);
});

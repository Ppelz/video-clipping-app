/**
 * Hostile and awkward input to the upload and processing pipeline, through the real queue,
 * processor, FFmpeg and storage. The failures that matter: a bad file must end in a clear
 * failed (or refused) state, keep nothing behind, and never stay stuck.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getDb } from "@/server/db";
import { deleteProject, getProject, listProjects, purgeProject } from "@/server/projects/service";
import { completeUpload } from "@/server/projects/uploads";
import { closeMediaQueue } from "@/server/queue";
import { closeRedis } from "@/server/redis";
import { ensureUserProfile } from "@/server/users";
import { grantPlan, putPart, startVideo, uploadVideo } from "./helpers";

const free = randomUUID();
const business = randomUUID();

function ffmpegFile(name: string, args: string[]): Buffer {
  const folder = mkdtempSync(path.join(tmpdir(), "clip-audit-"));
  const file = path.join(folder, name);
  try {
    execFileSync("ffmpeg", ["-v", "error", ...args, file]);
    return readFileSync(file);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function settled(userId: string, id: string, status: "READY" | "FAILED") {
  return vi.waitFor(
    async () => {
      await listProjects(userId);
      const project = await getProject(userId, id);
      expect(project.status).toBe(status);
      return project;
    },
    { timeout: 90_000, interval: 300 },
  );
}

beforeAll(async () => {
  await ensureUserProfile({ id: free, email: `${free}@test.invalid` });
  await ensureUserProfile({ id: business, email: `${business}@test.invalid` });
  await grantPlan(business);
});

afterAll(async () => {
  for (const userId of [free, business]) {
    for (const p of await getDb().project.findMany({ where: { userId } })) {
      // A finished upload may still be analysed automatically; wait for that before removing it.
      await vi.waitFor(
        async () => {
          const now = await getDb().project.findUnique({ where: { id: p.id } });
          if (!now) return;
          if (!now.deletedAt && now.status !== "UPLOADING") await deleteProject(userId, p.id);
          await purgeProject(userId, p.id);
        },
        { timeout: 90_000, interval: 500 },
      );
    }
    await getDb().user.deleteMany({ where: { id: userId } });
  }
  await closeMediaQueue();
  await closeRedis();
  await getDb().$disconnect();
}, 150_000);

describe("files that are not usable video", () => {
  it("refuses an empty file before an upload is created", async () => {
    await expect(startVideo(free, Buffer.alloc(0)).then(() => undefined)).rejects.toMatchObject({
      status: 400,
    });
    expect(await getDb().project.count({ where: { userId: free } })).toBe(0);
  });

  it("refuses a web page saved with a video name, keeping nothing", async () => {
    const page = Buffer.from(
      `<!doctype html><html><body>${"<p>hello</p>".repeat(400)}</body></html>`,
    );
    const { id } = await startVideo(free, page, "holiday.mp4");
    await putPart(free, id, 1, page);
    await expect(completeUpload(free, id)).rejects.toThrow(/isn't a video/);
    await expect(getProject(free, id)).rejects.toThrow(/not found/);
  });

  it("fails a video cut off part way through, with a reason, and keeps no job running", async () => {
    const whole = ffmpegFile("whole.mp4", [
      ...["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25", "-t", "8"],
      ...["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"],
    ]);
    // The index of an MP4 is at the end, so a half-uploaded file has no way to be read.
    const cut = whole.subarray(0, Math.floor(whole.length * 0.4));
    const id = await uploadVideo(free, cut);
    const project = await settled(free, id, "FAILED");
    expect(project).toMatchObject({ errorCode: "invalid_video" });
    expect(project.errorMessage ?? "").not.toBe("");
    const jobs = await getDb().processingJob.findMany({ where: { projectId: id } });
    expect(jobs.every((j) => j.status !== "RUNNING" && j.status !== "PENDING")).toBe(true);
  });
});

describe("a long video", () => {
  // One hour of a tiny, one-frame-a-second picture: long without being slow to make.
  let hour: Buffer;
  beforeAll(() => {
    hour = ffmpegFile("hour.mp4", [
      ...["-f", "lavfi", "-i", "color=c=0x303030:s=64x64:r=1", "-t", "3600"],
      ...["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30"],
    ]);
  });

  it("is stopped on the free plan, whose longest video is 20 minutes, and says so", async () => {
    const id = await uploadVideo(free, hour);
    const project = await settled(free, id, "FAILED");
    expect(project.errorCode).toBe("plan_limit");
    expect(project.errorMessage).toMatch(/20 minutes/);
  });

  it("is processed on a plan that allows it, with the right duration", async () => {
    const id = await uploadVideo(business, hour);
    const project = await settled(business, id, "READY");
    const metadata = await getDb().videoMetadata.findFirstOrThrow({
      where: { sourceVideo: { projectId: id } },
    });
    expect(metadata.durationMs).toBeGreaterThan(3_590_000);
    expect(metadata.durationMs).toBeLessThan(3_610_000);
    expect(project.status).toBe("READY");
  });
});

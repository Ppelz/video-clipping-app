/**
 * The export workflow end to end: composition and settings validation, the export record, the
 * queue, the processor with real FFmpeg, storage read-back, signed downloads that expire, who may
 * download what, retries, retention cleanup and history. Only the web service layer is called
 * directly; the HTTP routes are covered by the browser run.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EXPORT_ERROR_MESSAGES } from "@clipping/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Read once, when the environment is first used: a short link life to test expiry, one day kept.
vi.hoisted(() => {
  process.env.EXPORT_DOWNLOAD_URL_SECONDS = "3";
  process.env.EXPORT_RETENTION_DAYS = "1";
});

import { getDb } from "@/server/db";
import {
  createExports,
  deleteExport,
  getExport,
  getExportFile,
  getExportOptions,
  listExports,
  removeExpiredExports,
  retryExport,
} from "@/server/exports/service";
import { saveClips } from "@/server/projects/clips";
import { deleteProject, listProjects, purgeProject } from "@/server/projects/service";
import { closeMediaQueue } from "@/server/queue";
import { closeRedis } from "@/server/redis";
import { objectSize, signViewUrl } from "@/server/storage";
import { ensureUserProfile } from "@/server/users";
import { uploadVideo, grantPlan } from "./helpers";

const owner = randomUUID();
const stranger = randomUUID();
let projectId: string;
let sourceVideoId: string;
let compositionId: string;
let clips: { id: string; title: string }[];

function makeVideo(seconds = 20): Buffer {
  const folder = mkdtempSync(path.join(tmpdir(), "clip-export-"));
  const file = path.join(folder, "talk.mp4");
  try {
    execFileSync("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", `color=c=0x202020:s=640x360:r=25:d=${seconds}`],
      ...["-f", "lavfi", "-i", `sine=frequency=330:sample_rate=48000`, "-t", String(seconds)],
      ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-c:a", "aac"],
      ...["-shortest", file],
    ]);
    return readFileSync(file);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const WORDS = [
  ["growth", 5000, 5600],
  ["is", 5600, 5800],
  ["the", 5800, 6000],
  ["whole", 6000, 6500],
  ["game", 6500, 7200],
] as const;

async function ready(userId: string, id: string) {
  await vi.waitFor(
    async () => {
      await listProjects(userId);
      expect(await getDb().project.findUnique({ where: { id } })).toMatchObject({
        status: "READY",
      });
    },
    { timeout: 45_000, interval: 250 },
  );
}

async function saveThree() {
  const composition = await getDb().clipComposition.findUniqueOrThrow({
    where: { id: compositionId },
  });
  const base = {
    aspectRatio: "9:16",
    captionsEnabled: false,
    captionStyle: "modern",
    captionPosition: "bottom",
    selected: true,
  };
  const saved = await saveClips(owner, {
    projectId,
    version: composition.version,
    clips: [
      { ...base, title: "Opening", startMs: 1000, endMs: 4000 },
      { ...base, title: "The point", startMs: 5000, endMs: 8000, captionsEnabled: true },
      { ...base, title: "Closing", startMs: 10_000, endMs: 13_000 },
    ],
  });
  clips = saved.clips.map((c) => ({ id: c.id, title: c.title }));
}

const settings = {
  mode: "combined",
  aspect: "9:16",
  resolution: "720p",
  normalizeAudio: false,
} as const;

async function finished(id: string, status: "SUCCEEDED" | "FAILED" = "SUCCEEDED") {
  return vi.waitFor(
    async () => {
      const view = await getExport(owner, projectId, id);
      expect(view.status).toBe(status);
      return view;
    },
    { timeout: 120_000, interval: 300 },
  );
}

async function fetchExport(key: string): Promise<string> {
  const response = await fetch(await signViewUrl(key));
  expect(response.ok).toBe(true);
  const folder = mkdtempSync(path.join(tmpdir(), "clip-export-dl-"));
  const file = path.join(folder, "export.mp4");
  writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  return file;
}

const probe = (file: string) => {
  const info = JSON.parse(
    execFileSync("ffprobe", [
      ...["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file],
    ]).toString(),
  ) as {
    streams: { codec_type: string; codec_name: string; width?: number; height?: number }[];
    format: { duration: string };
  };
  const video = info.streams.find((s) => s.codec_type === "video")!;
  return {
    width: video.width!,
    height: video.height!,
    codecs: info.streams.map((s) => s.codec_name).sort(),
    seconds: Number(info.format.duration),
  };
};

function frame(file: string, seconds: number): Buffer {
  return execFileSync("ffmpeg", [
    ...["-v", "error", "-ss", String(seconds), "-i", file, "-frames:v", "1"],
    ...["-f", "rawvideo", "-pix_fmt", "gray", "-"],
  ]);
}
const difference = (a: Buffer, b: Buffer) => {
  let total = 0;
  for (let i = 0; i < a.length; i += 1) total += Math.abs(a[i]! - b[i]!);
  return total / a.length;
};

describe("export and download", () => {
  beforeAll(async () => {
    await ensureUserProfile({ id: owner, email: `${owner}@test.invalid` });
    await grantPlan(owner);
    await ensureUserProfile({ id: stranger, email: `${stranger}@test.invalid` });
    await grantPlan(stranger);
    projectId = await uploadVideo(owner, makeVideo());
    await ready(owner, projectId);
    const project = await getDb().project.findUniqueOrThrow({
      where: { id: projectId },
      include: { sourceVideo: true, compositions: true },
    });
    sourceVideoId = project.sourceVideo!.id;
    compositionId = project.compositions[0]!.id;
    const transcription = await getDb().transcription.create({
      data: { sourceVideoId, status: "SUCCEEDED", provider: "test", language: "en" },
    });
    await getDb().transcriptSegment.create({
      data: {
        transcriptionId: transcription.id,
        position: 0,
        startMs: 5000,
        endMs: 7200,
        text: "Growth is the whole game.",
        words: WORDS.map(([text, startMs, endMs]) => ({ text, startMs, endMs })),
      },
    });
    await saveThree();
  });

  afterAll(async () => {
    for (const userId of [owner, stranger]) {
      for (const p of await getDb().project.findMany({ where: { userId } })) {
        if (!p.deletedAt && p.status !== "UPLOADING") await deleteProject(p.userId, p.id);
        await purgeProject(p.userId, p.id);
      }
      await getDb().user.deleteMany({ where: { id: userId } });
    }
    await closeMediaQueue();
    await closeRedis();
    await getDb().$disconnect();
  });

  // --- validation: nothing is queued for a request that cannot work ----------------------------

  it("refuses requests that are malformed, unknown or impossible, and queues nothing", async () => {
    const before = await getDb().export.count();
    for (const bad of [
      { ...settings, aspect: "original" },
      { ...settings, aspect: "2:1" },
      { ...settings, resolution: "8k" },
      { ...settings, mode: "zip" },
      { ...settings, captions: "neon" },
      { ...settings, clipIds: [] },
      { ...settings, extra: true },
      {},
    ]) {
      await expect(createExports(owner, projectId, bad), JSON.stringify(bad)).rejects.toMatchObject(
        { status: 400 },
      );
    }
    // A clip that is not in this composition.
    await expect(
      createExports(owner, projectId, { ...settings, clipIds: [randomUUID()] }),
    ).rejects.toMatchObject({ status: 404 });
    // 4K is off on this server and this source is far smaller anyway.
    await expect(
      createExports(owner, projectId, { ...settings, resolution: "2160p" }),
    ).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/4K/) });
    const options = await getExportOptions(owner, projectId);
    expect(options.resolutions["2160p"].available).toBe(false);
    expect(options.resolutions["1080p"].available).toBe(true);
    expect(await getDb().export.count()).toBe(before);
  });

  it("refuses to export nothing, a clip outside the video, or captions without a transcript", async () => {
    const quiet = { ...settings, captions: "none" } as const;
    await getDb().clipSelection.updateMany({
      where: { compositionId },
      data: { selected: false },
    });
    await expect(createExports(owner, projectId, quiet)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/No clips are chosen/),
    });
    await getDb().clipSelection.updateMany({ where: { compositionId }, data: { selected: true } });

    await getDb().clipSelection.update({
      where: { id: clips[2]!.id },
      data: { startMs: 50_000, endMs: 53_000 },
    });
    await expect(createExports(owner, projectId, quiet)).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/"Closing" is outside the video/),
    });
    await getDb().clipSelection.update({
      where: { id: clips[2]!.id },
      data: { startMs: 10_000, endMs: 13_000 },
    });

    await getDb().transcription.updateMany({
      where: { sourceVideoId },
      data: { status: "FAILED" },
    });
    await expect(
      createExports(owner, projectId, { ...settings, captions: "karaoke" }),
    ).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/transcript/i) });
    await getDb().transcription.updateMany({
      where: { sourceVideoId },
      data: { status: "SUCCEEDED" },
    });
    expect(await getDb().export.count({ where: { compositionId } })).toBe(0);
  });

  // --- the workflow -----------------------------------------------------------------------------

  let combinedId: string;

  it("exports the selected clips as one video in the chosen shape, quality and captions", async () => {
    const created = await createExports(owner, projectId, {
      ...settings,
      captions: "clip",
      normalizeAudio: true,
    });
    expect(created.exports).toHaveLength(1);
    expect(created.exports[0]!.reused).toBe(false);
    combinedId = created.exports[0]!.id;

    // The record exists straight away and is followed to the end.
    const seen = new Set<string>();
    let furthest = 0;
    const view = await vi.waitFor(
      async () => {
        const current = await getExport(owner, projectId, combinedId);
        seen.add(current.status);
        furthest = Math.max(furthest, current.progress);
        expect(current.status).toBe("SUCCEEDED");
        return current;
      },
      { timeout: 120_000, interval: 150 },
    );
    expect(furthest).toBeGreaterThan(0);
    expect(view.progress).toBe(100);
    expect(view).toMatchObject({
      mode: "combined",
      attempt: 1,
      audioNormalized: true,
      videoCodec: "h264",
      audioCodec: "aac",
      expired: false,
      error: null,
    });
    expect(view.settings).toMatchObject({ aspect: "9:16", resolution: "720p", captions: "clip" });
    expect(view.clips.map((c) => c.title)).toEqual(["Opening", "The point", "Closing"]);
    expect(view.width! / view.height!).toBeCloseTo(9 / 16, 2);
    expect(view.durationMs).toBeGreaterThan(8500);
    expect(view.durationMs).toBeLessThan(9700);
    expect(view.log.some((e) => e.message.startsWith("Checks passed"))).toBe(true);
    // Kept for the retention period (one day here).
    const keptMs = new Date(view.expiresAt!).getTime() - Date.now();
    expect(keptMs).toBeGreaterThan(23 * 3_600_000);
    expect(keptMs).toBeLessThan(25 * 3_600_000);

    // The stored file is what the record says it is.
    const row = await getDb().export.findUniqueOrThrow({ where: { id: combinedId } });
    expect(await objectSize(row.storageKey!)).toBe(view.sizeBytes);
    expect(await objectSize(row.thumbnailKey!)).toBeGreaterThan(0);
    const file = await fetchExport(row.storageKey!);
    const facts = probe(file);
    expect(facts.codecs).toEqual(["aac", "h264"]);
    expect([facts.width, facts.height]).toEqual([view.width, view.height]);
    expect(facts.seconds).toBeCloseTo(view.durationMs! / 1000, 1);

    // Job tracking.
    const jobs = await getDb().processingJob.findMany({
      where: { projectId, type: "EXPORT" },
    });
    expect(jobs).toEqual([
      expect.objectContaining({ queueJobId: `export-${combinedId}-1`, status: "SUCCEEDED" }),
    ]);
  });

  it("burns the captions into the exported file, in the clip that has them", async () => {
    const quiet = await createExports(owner, projectId, { ...settings, captions: "none" });
    const quietView = await finished(quiet.exports[0]!.id);
    const withKey = (await getDb().export.findUniqueOrThrow({ where: { id: combinedId } }))
      .storageKey!;
    const withoutKey = (await getDb().export.findUniqueOrThrow({ where: { id: quietView.id } }))
      .storageKey!;
    const [withCaptions, without] = [await fetchExport(withKey), await fetchExport(withoutKey)];
    // "whole" is spoken 1.0 s into the second clip, which starts 3 s into the export.
    expect(difference(frame(withCaptions, 4.1), frame(without, 4.1))).toBeGreaterThan(1);
    // The first clip has no captions, so the two exports match there.
    expect(difference(frame(withCaptions, 1.0), frame(without, 1.0))).toBeLessThan(1);
  });

  it("makes one file per clip when asked, tied together", async () => {
    const created = await createExports(owner, projectId, {
      ...settings,
      mode: "separate",
      captions: "none",
      clipIds: [clips[0]!.id, clips[2]!.id],
    });
    expect(created.exports).toHaveLength(2);
    expect(created.batchId).toMatch(/^[0-9a-f-]{36}$/);
    const views = await Promise.all(created.exports.map((e) => finished(e.id)));
    expect(views.map((v) => v.title).sort()).toEqual(["Closing", "Opening"]);
    expect(new Set(views.map((v) => v.batchId)).size).toBe(1);
    for (const view of views) {
      expect(view.mode).toBe("separate");
      expect(view.durationMs).toBeGreaterThan(2700);
      expect(view.durationMs).toBeLessThan(3400);
    }
  });

  it("shares an identical request instead of rendering it twice", async () => {
    const before = await getDb().export.count({ where: { compositionId } });
    const again = await createExports(owner, projectId, {
      ...settings,
      captions: "clip",
      normalizeAudio: true,
    });
    expect(again.exports).toEqual([{ id: combinedId, reused: true }]);
    expect(await getDb().export.count({ where: { compositionId } })).toBe(before);
    // A different quality is a different file.
    const other = await createExports(owner, projectId, { ...settings, resolution: "1080p" });
    expect(other.exports[0]!.reused).toBe(false);
    await finished(other.exports[0]!.id);
  });

  // --- downloads --------------------------------------------------------------------------------

  it("hands the owner a signed link that works, then stops working", async () => {
    const file = await getExportFile(owner, projectId, combinedId, "video");
    expect(file.downloadName).toBe("Test 3 clips.mp4");
    expect(file.expiresInSeconds).toBe(3);

    const url = await signViewUrl(file.key, file.downloadName, file.expiresInSeconds);
    expect(new URL(url).searchParams.get("X-Amz-Expires")).toBe("3");
    const first = await fetch(url);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-disposition")).toMatch(/attachment; filename\*=UTF-8''Test/);
    expect((await first.arrayBuffer()).byteLength).toBe(
      (await getExport(owner, projectId, combinedId)).sizeBytes,
    );

    await new Promise((resolve) => setTimeout(resolve, 4500));
    // S3 services answer an expired link with 400 or 403, never with the file.
    const expired = await fetch(url);
    expect([400, 403]).toContain(expired.status);
    expect(expired.headers.get("content-type")).not.toMatch(/video/);
    // Asking again makes a fresh link; each download is counted.
    const fresh = await signViewUrl(file.key, file.downloadName, file.expiresInSeconds);
    expect((await fetch(fresh)).status).toBe(200);
    const view = await getExport(owner, projectId, combinedId);
    expect(view.downloadCount).toBeGreaterThanOrEqual(1);
    expect(view.lastDownloadedAt).not.toBeNull();
  });

  it("does not let anyone else see, download, retry or delete an export", async () => {
    await expect(getExport(stranger, projectId, combinedId)).rejects.toMatchObject({ status: 404 });
    await expect(getExportFile(stranger, projectId, combinedId, "video")).rejects.toMatchObject({
      status: 404,
    });
    await expect(getExportFile(stranger, projectId, combinedId, "thumbnail")).rejects.toMatchObject(
      { status: 404 },
    );
    await expect(retryExport(stranger, projectId, combinedId)).rejects.toMatchObject({
      status: 404,
    });
    await expect(deleteExport(stranger, projectId, combinedId)).rejects.toMatchObject({
      status: 404,
    });
    await expect(listExports(stranger, projectId)).rejects.toMatchObject({ status: 404 });
    await expect(createExports(stranger, projectId, settings)).rejects.toMatchObject({
      status: 404,
    });
    // A made-up id, and a real id under a project that is not theirs, look the same.
    await expect(getExport(owner, projectId, randomUUID())).rejects.toMatchObject({ status: 404 });
    await expect(getExport(owner, randomUUID(), combinedId)).rejects.toMatchObject({ status: 404 });
    expect(await getDb().export.count({ where: { id: combinedId } })).toBe(1);
  });

  // --- failing and trying again -----------------------------------------------------------------

  it("explains a failure plainly, and a retry makes the export", async () => {
    // A request the processor cannot cut: its clip lies beyond the end of the video.
    const row = await getDb().export.create({
      data: {
        compositionId,
        compositionVersion: 0,
        title: "Broken",
        mode: "combined",
        resolution: "720p",
        requestHash: "broken-1",
        segments: 1,
        settings: { ...settings, framing: "clip", captions: "none" },
        clips: [
          {
            id: clips[0]!.id,
            title: "Broken",
            startMs: 90_000,
            endMs: 93_000,
            format: {
              aspect: "9:16",
              reframe: "center",
              focusX: 0.5,
              focusY: 0.5,
              captions: null,
            },
          },
        ],
      },
    });
    const { trySyncExport } = await import("@/server/exports/service");
    await trySyncExport(row.id);
    const failed = await finished(row.id, "FAILED");
    expect(failed.error).toEqual({
      code: "invalid_range",
      message: EXPORT_ERROR_MESSAGES.invalid_range,
    });
    expect(failed.downloadUrl).toBeNull();
    expect(failed.sizeBytes).toBeNull();
    await expect(getExportFile(owner, projectId, row.id, "video")).rejects.toMatchObject({
      status: 404,
    });
    // Nothing half-made was left in storage.
    expect(await getDb().export.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      storageKey: null,
    });
    // Only a failed export can be retried.
    await expect(retryExport(owner, projectId, combinedId)).rejects.toMatchObject({ status: 409 });

    // Fix the cause, then try again: a new attempt runs as a new job and succeeds.
    await getDb().export.update({
      where: { id: row.id },
      data: {
        clips: [
          {
            id: clips[0]!.id,
            title: "Broken",
            startMs: 1000,
            endMs: 3000,
            format: {
              aspect: "9:16",
              reframe: "center",
              focusX: 0.5,
              focusY: 0.5,
              captions: null,
            },
          },
        ],
      },
    });
    await retryExport(owner, projectId, row.id);
    const retried = await finished(row.id);
    expect(retried).toMatchObject({ attempt: 2, error: null });
    expect(retried.durationMs).toBeGreaterThan(1700);
    const jobs = await getDb().processingJob.findMany({
      where: { projectId, type: "EXPORT", queueJobId: { startsWith: `export-${row.id}` } },
      orderBy: { queueJobId: "asc" },
    });
    expect(jobs.map((j) => [j.queueJobId, j.status])).toEqual([
      [`export-${row.id}-1`, "FAILED"],
      [`export-${row.id}-2`, "SUCCEEDED"],
    ]);
  });

  // --- history ---------------------------------------------------------------------------------

  it("lists the history newest first, a page at a time, without repeats", async () => {
    const all = await getDb().export.count({ where: { compositionId } });
    expect(all).toBeGreaterThanOrEqual(6);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 10; pages += 1) {
      const page = await listExports(owner, projectId, { limit: 2, cursor });
      expect(page.exports.length).toBeLessThanOrEqual(2);
      seen.push(...page.exports.map((e) => e.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toHaveLength(all);
    expect(new Set(seen).size).toBe(all);
    const dates = (await listExports(owner, projectId, { limit: 100 })).exports.map(
      (e) => e.createdAt,
    );
    expect([...dates].sort().reverse()).toEqual(dates);
  });

  // --- cleanup ----------------------------------------------------------------------------------

  it("removes files past their retention but keeps the history entry", async () => {
    const row = await getDb().export.findUniqueOrThrow({ where: { id: combinedId } });
    const keys = [row.storageKey!, row.thumbnailKey!];
    // Not due yet: nothing happens.
    await removeExpiredExports();
    expect(await objectSize(keys[0]!)).not.toBeNull();

    await getDb().export.update({
      where: { id: combinedId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    expect(await removeExpiredExports()).toBeGreaterThanOrEqual(1);
    for (const key of keys) expect(await objectSize(key)).toBeNull();

    const view = await getExport(owner, projectId, combinedId);
    expect(view).toMatchObject({ status: "SUCCEEDED", expired: true, downloadUrl: null });
    await expect(getExportFile(owner, projectId, combinedId, "video")).rejects.toMatchObject({
      status: 404,
      message: expect.stringMatching(/removed after its retention/),
    });
    expect(
      (await listExports(owner, projectId, { limit: 100 })).exports.map((e) => e.id),
    ).toContain(combinedId);
    // The same request can be made again now that the file is gone.
    const again = await createExports(owner, projectId, {
      ...settings,
      captions: "clip",
      normalizeAudio: true,
    });
    expect(again.exports[0]).toMatchObject({ reused: false });
    expect(again.exports[0]!.id).not.toBe(combinedId);
    await finished(again.exports[0]!.id);
  });

  it("deletes an export and its files, but not while it is rendering", async () => {
    const started = await createExports(owner, projectId, {
      ...settings,
      resolution: "1080p",
      aspect: "4:5",
      captions: "none",
    });
    const id = started.exports[0]!.id;
    await expect(deleteExport(owner, projectId, id)).rejects.toMatchObject({ status: 409 });
    await finished(id);
    const row = await getDb().export.findUniqueOrThrow({ where: { id } });
    await deleteExport(owner, projectId, id);
    expect(await getDb().export.count({ where: { id } })).toBe(0);
    expect(await objectSize(row.storageKey!)).toBeNull();
    expect(await objectSize(row.thumbnailKey!)).toBeNull();
  });

  it("removes every export file when the project is deleted for good", async () => {
    const other = await uploadVideo(owner, makeVideo(6), "short.mp4");
    await ready(owner, other);
    const composition = await getDb().clipComposition.findFirstOrThrow({
      where: { projectId: other },
    });
    await saveClips(owner, {
      projectId: other,
      version: composition.version,
      clips: [
        {
          title: "Only",
          startMs: 500,
          endMs: 3500,
          aspectRatio: "1:1",
          captionsEnabled: false,
          captionStyle: "modern",
          captionPosition: "bottom",
          selected: true,
        },
      ],
    });
    const created = await createExports(owner, other, { ...settings, aspect: "1:1" });
    const id = created.exports[0]!.id;
    await vi.waitFor(
      async () => {
        expect((await getExport(owner, other, id)).status).toBe("SUCCEEDED");
      },
      { timeout: 90_000, interval: 300 },
    );
    const row = await getDb().export.findUniqueOrThrow({ where: { id } });
    expect(await objectSize(row.storageKey!)).not.toBeNull();
    await deleteProject(owner, other);
    await purgeProject(owner, other);
    expect(await objectSize(row.storageKey!)).toBeNull();
    expect(await getDb().export.count({ where: { id } })).toBe(0);
  });
  // --- plan limits ------------------------------------------------------------------------------

  it("counts each export once however often it was retried, and enforces limits under a race", async () => {
    // Every export that finished, including the retried one, is in the ledger exactly once.
    // (Deleting an export later does not give the usage back, so the ledger may hold more.)
    const finishedExports = await getDb().export.findMany({
      where: { composition: { project: { userId: owner } }, status: "SUCCEEDED" },
      select: { id: true },
    });
    expect(finishedExports.length).toBeGreaterThan(0);
    const rows = await getDb().usageRecord.findMany({
      where: { userId: owner, kind: "EXPORT" },
      select: { idempotencyKey: true, quantity: true },
    });
    for (const { id } of finishedExports) {
      expect(rows.filter((r) => r.idempotencyKey === `export:${id}`)).toHaveLength(1);
    }
    expect(rows.every((r) => /^export:/.test(r.idempotencyKey) && Number(r.quantity) === 1)).toBe(
      true,
    );

    // On the Free plan with one export left in the month, two requests at once: one wins.
    await grantPlan(owner, "FREE");
    await getDb().usageRecord.deleteMany({ where: { userId: owner, kind: "EXPORT" } });
    for (let i = 0; i < 4; i += 1) {
      await getDb().usageRecord.create({
        data: {
          userId: owner,
          kind: "EXPORT",
          quantity: 1,
          idempotencyKey: `seed:${randomUUID()}`,
        },
      });
    }
    const results = await Promise.allSettled([
      createExports(owner, projectId, { ...settings, aspect: "1:1" }),
      createExports(owner, projectId, { ...settings, aspect: "16:9" }),
    ]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason).toMatchObject({ status: 402 });
    for (const r of won) {
      for (const e of (r as PromiseFulfilledResult<Awaited<ReturnType<typeof createExports>>>).value
        .exports) {
        await finished(e.id);
      }
    }
    // Quality beyond the plan is refused by the server, whatever the page offered.
    await expect(
      createExports(owner, projectId, { ...settings, aspect: "4:5", resolution: "1080p" }),
    ).rejects.toMatchObject({ status: 402 });
    const options = await getExportOptions(owner, projectId);
    expect(options.plan.maxClipsPerExport).toBe(3);
  });
});

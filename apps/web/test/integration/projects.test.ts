/**
 * Ingestion and project services against the real database, queue, object storage and
 * processor, including that one user cannot reach another's projects.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getDb } from "@/server/db";
import { getEnv } from "@/server/env";
import { removeAbandonedUploads } from "@/server/maintenance";
import { saveClips, setClipSelected } from "@/server/projects/clips";
import { importFromUrl } from "@/server/projects/imports";
import * as projects from "@/server/projects/service";
import * as uploads from "@/server/projects/uploads";
import { PART_BYTES } from "@/server/projects/verify";
import { closeMediaQueue } from "@/server/queue";
import { closeRedis } from "@/server/redis";
import { projectFolder, signViewUrl } from "@/server/storage";
import { ensureUserProfile } from "@/server/users";
import { makeLargeVideo, putPart, startVideo, uploadVideo, grantPlan } from "./helpers";

const owner = randomUUID();
const stranger = randomUUID();
let video: Buffer;
let large: Buffer;
let projectId: string;

const clip = {
  title: "Opening",
  startMs: 0,
  endMs: 800,
  aspectRatio: "9:16",
  captionsEnabled: true,
  captionStyle: "minimal",
  captionPosition: "bottom",
  selected: true,
} as const;

async function storedKeys(id: string) {
  const env = getEnv();
  const client = new S3Client({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    forcePathStyle: true,
    credentials: {
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    },
  });
  const page = await client.send(
    new ListObjectsV2Command({ Bucket: env.S3_BUCKET, Prefix: `${projectFolder(owner, id)}/` }),
  );
  return (page.Contents ?? []).map((object) => object.Key!);
}

/** Looks the way a visitor's page views would, until the project settles. */
async function settled(id: string, status: "READY" | "FAILED") {
  return vi.waitFor(
    async () => {
      await projects.listProjects(owner);
      const project = await projects.getProject(owner, id);
      expect(project.status).toBe(status);
      return project;
    },
    { timeout: 45_000, interval: 250 },
  );
}

beforeAll(async () => {
  video = await readFile(fileURLToPath(new URL("../fixtures/sample.mp4", import.meta.url)));
  large = makeLargeVideo();
  for (const id of [owner, stranger]) {
    await ensureUserProfile({ id, email: `${id}@test.invalid` });
    await grantPlan(id);
  }
});

afterAll(async () => {
  for (const p of await getDb().project.findMany({ where: { userId: owner } })) {
    if (!p.deletedAt && p.status !== "UPLOADING") await projects.deleteProject(owner, p.id);
    await projects.purgeProject(owner, p.id);
  }
  await getDb().user.deleteMany({ where: { id: { in: [owner, stranger] } } });
  await closeMediaQueue();
  await closeRedis();
  await getDb().$disconnect();
});

describe("file upload", () => {
  it("rejects files by name, type and size before anything is stored", async () => {
    const base = { title: "T", fileName: "talk.mp4", sizeBytes: 10 };
    for (const [change, reason] of [
      [{ fileName: "notes.txt" }, /MP4/],
      [{ contentType: "text/html" }, /video/],
      [{ sizeBytes: 0 }, /./],
      [{ sizeBytes: projects.maxUploadBytes() + 1 }, /larger/],
    ] as const) {
      await expect(uploads.startUpload(owner, { ...base, ...change })).rejects.toThrow(reason);
    }
    expect((await projects.listProjects(owner)).items).toEqual([]);
  });

  it("does not complete until every byte has arrived, and resumes", async () => {
    expect(large.length).toBeGreaterThan(PART_BYTES);
    const started = await startVideo(owner, large, "large.mkv");
    const { id, partSize, partCount } = started;
    expect(partCount).toBe(Math.ceil(large.length / partSize));
    await expect(uploads.completeUpload(owner, id)).rejects.toThrow(/didn't arrive/);

    // A signed URL accepts only the length it was signed for.
    expect((await putPart(owner, id, 1, large.subarray(0, 100))).ok).toBe(false);
    expect((await putPart(owner, id, 1, large.subarray(0, partSize))).ok).toBe(true);
    await expect(uploads.completeUpload(owner, id)).rejects.toThrow(/didn't arrive/);
    expect(await projects.getProject(owner, id)).toMatchObject({
      status: "UPLOADING",
      sourcePath: null,
    });
    expect((await uploads.getUploadState(owner, id)).uploaded).toEqual([1]);

    for (let n = 2; n <= partCount; n += 1) {
      const part = large.subarray((n - 1) * partSize, n * partSize);
      expect((await putPart(owner, id, n, part)).ok).toBe(true);
    }
    // Two simultaneous completions, then a repeat: all succeed, counted once.
    await Promise.all([uploads.completeUpload(owner, id), uploads.completeUpload(owner, id)]);
    await uploads.completeUpload(owner, id);
    const done = await settled(id, "READY");
    expect(Number(done.sizeBytes)).toBe(large.length);
    expect(done).toMatchObject({ width: 640, height: 360, videoCodec: "rawvideo" });
    expect(await getDb().usageRecord.count({ where: { projectId: id } })).toBe(2);
  });

  it("verifies, reads every detail and makes the images", async () => {
    projectId = await uploadVideo(owner, video);
    const project = await settled(projectId, "READY");
    expect(project).toMatchObject({
      width: 160,
      height: 120,
      aspectRatio: "4:3",
      videoCodec: "h264",
      audioCodec: "aac",
      audioStreamCount: 1,
    });
    expect(project.audioSampleRate).toBeGreaterThan(0);
    expect(project.frameRate).toBeGreaterThan(0);
    expect(project.previewKeys.length).toBeGreaterThan(0);

    // Signed viewing links work for the video and the images; the bare object does not.
    const stored = await fetch(await signViewUrl(project.sourcePath!));
    expect(Buffer.from(await stored.arrayBuffer()).equals(video)).toBe(true);
    for (const key of [project.thumbnailPath!, project.previewKeys[0]!]) {
      const image = await fetch(await signViewUrl(key));
      expect(image.headers.get("content-type")).toBe("image/jpeg");
    }
    const unsigned = (await signViewUrl(project.sourcePath!)).split("?")[0]!;
    expect((await fetch(unsigned)).ok).toBe(false);

    const jobs = await getDb().processingJob.findMany({
      where: { projectId, type: "PROCESS" },
    });
    expect(jobs.map((j) => [j.type, j.status])).toEqual([["PROCESS", "SUCCEEDED"]]);
  });

  it("rejects a file that is not a video, keeping nothing", async () => {
    const junk = Buffer.from("this is not a video at all");
    const { id } = await startVideo(owner, junk);
    await putPart(owner, id, 1, junk);
    await expect(uploads.completeUpload(owner, id)).rejects.toThrow(/isn't a video/);
    await expect(projects.getProject(owner, id)).rejects.toThrow(/not found/);
    expect(await storedKeys(id)).toEqual([]);
  });

  it("reports a damaged video as failed", async () => {
    const damaged = Buffer.concat([video.subarray(0, 32), Buffer.alloc(4000, 7)]);
    const id = await uploadVideo(owner, damaged);
    expect(await settled(id, "FAILED")).toMatchObject({ errorCode: "invalid_video" });
  });

  it("removes a cancelled upload and, later, abandoned ones", async () => {
    const cancelled = await startVideo(owner, video);
    await putPart(owner, cancelled.id, 1, video);
    await projects.discardProject(owner, cancelled.id);
    await expect(projects.getProject(owner, cancelled.id)).rejects.toThrow(/not found/);

    const abandoned = await startVideo(owner, video);
    await removeAbandonedUploads();
    expect((await projects.getProject(owner, abandoned.id)).status).toBe("UPLOADING");
    await removeAbandonedUploads(new Date(Date.now() + 25 * 3_600_000));
    await expect(projects.getProject(owner, abandoned.id)).rejects.toThrow(/not found/);
    // Finished projects are never touched by the cleanup.
    expect((await projects.getProject(owner, projectId)).status).toBe("READY");
  });
});

describe("link import", () => {
  it("refuses links it cannot or may not fetch, creating nothing", async () => {
    const before = await getDb().project.count({ where: { userId: owner } });
    for (const [url, reason] of [
      ["not a link", /link/i],
      ["http://example.com/a.mp4", /https/],
      ["https://127.0.0.1/a.mp4", /./],
      ["https://www.youtube.com/watch?v=abc", /download/],
    ] as const) {
      await expect(importFromUrl(owner, { url, rightsConfirmed: true })).rejects.toThrow(reason);
    }
    await expect(
      importFromUrl(owner, { url: "https://example.com/a.mp4", rightsConfirmed: false }),
    ).rejects.toThrow();
    expect(await getDb().project.count({ where: { userId: owner } })).toBe(before);
  });

  it("reports a link that cannot be fetched, with the reason, and retries it", async () => {
    // A reserved name that never resolves.
    const { id } = await importFromUrl(owner, {
      url: "https://videos.invalid/talk.mp4",
      rightsConfirmed: true,
    });
    const failed = await settled(id, "FAILED");
    expect(failed.errorCode).toBe("invalid_url");
    expect(failed.errorMessage).toMatch(/could not be found/);
    expect(failed.sourcePath).toBeNull();

    await projects.retryProcessing(owner, id);
    expect((await projects.getProject(owner, id)).attempt).toBe(failed.attempt + 1);
    await settled(id, "FAILED");
  });
});

describe("projects", () => {
  it("saves ordered clips and detects a stale editor", async () => {
    const first = await saveClips(owner, {
      projectId,
      version: 0,
      clips: [clip, { ...clip, title: "Second" }],
    });
    const [a, b] = first.clips;
    const reordered = await saveClips(owner, {
      projectId,
      version: first.version,
      clips: [
        { ...clip, id: b!.id, title: "Second" },
        { ...clip, id: a!.id },
      ],
    });
    expect(reordered.clips.map((c) => c.id)).toEqual([b!.id, a!.id]);
    await expect(saveClips(owner, { projectId, version: 0, clips: [] })).rejects.toThrow(
      /elsewhere/,
    );
    await expect(
      saveClips(owner, {
        projectId,
        version: reordered.version,
        clips: [{ ...clip, endMs: 60_000 }],
      }),
    ).rejects.toThrow(/after the video/);
    expect((await projects.getProject(owner, projectId)).clips).toHaveLength(2);
  });

  it("gives another user no access", async () => {
    const { clips, clipsVersion } = await projects.getProject(owner, projectId);
    const unfinished = (await startVideo(owner, video)).id;
    // Thunks, so each rejection has a handler as soon as its promise exists.
    for (const attempt of [
      () => projects.getProject(stranger, projectId),
      () => projects.deleteProject(stranger, projectId),
      () => projects.discardProject(stranger, unfinished),
      () => projects.purgeProject(stranger, unfinished),
      () => projects.retryProcessing(stranger, projectId),
      () => projects.setExportResolution(stranger, projectId, "720p"),
      () => uploads.getUploadState(stranger, unfinished),
      () => uploads.signUploadParts(stranger, unfinished, { partNumbers: [1] }),
      () => uploads.completeUpload(stranger, unfinished),
      () => saveClips(stranger, { projectId, version: clipsVersion, clips: [] }),
      () => setClipSelected(stranger, clips[0]!.id, false),
    ]) {
      await expect(attempt()).rejects.toThrow(/not found/);
    }
    expect((await projects.listProjects(stranger)).items).toEqual([]);
    await expect(projects.getProject(owner, "not-a-uuid")).rejects.toThrow(/not found/);
  });

  it("removes every stored file when purged", async () => {
    expect((await storedKeys(projectId)).length).toBeGreaterThan(2);
    await projects.deleteProject(owner, projectId);
    await projects.purgeProject(owner, projectId);
    expect(await storedKeys(projectId)).toEqual([]);
  });
});

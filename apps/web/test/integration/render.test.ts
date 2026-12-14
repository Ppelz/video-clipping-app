/**
 * Clip rendering end to end: web service, queue, processor, FFmpeg, object storage and
 * PostgreSQL, with no AI involved. The processor's own tests cover trimming accuracy and
 * audio sync in detail; this proves the pieces agree about keys, statuses and ownership.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createRenders,
  deleteRender,
  getRenderFile,
  listRenders,
  retryRender,
} from "@/server/clips/service";
import { getDb } from "@/server/db";
import { deleteProject, listProjects, purgeProject } from "@/server/projects/service";
import { closeMediaQueue } from "@/server/queue";
import { closeRedis } from "@/server/redis";
import { deleteObject, objectSize, signViewUrl } from "@/server/storage";
import { ensureUserProfile } from "@/server/users";
import { uploadVideo, grantPlan } from "./helpers";

const owner = randomUUID();
// These tests are about rendering. If the video were analysed automatically, a transcript could
// arrive at any moment and change the length checks below (a race on a stack that has AI set up).
process.env.ANALYSIS_AUTO = "false";
const stranger = randomUUID();
let projectId: string;
let sourceKey: string;
let compositionId: string;

function makeVideo(): Buffer {
  const folder = mkdtempSync(path.join(tmpdir(), "clip-render-"));
  const file = path.join(folder, "talk.mp4");
  try {
    execFileSync("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25"],
      ...["-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000", "-t", "20"],
      ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-c:a", "aac"],
      ...["-shortest", file],
    ]);
    return readFileSync(file);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function selection(startMs: number, endMs: number, title = "Clip") {
  return getDb().clipSelection.create({
    data: {
      compositionId,
      title,
      startMs,
      endMs,
      position: Math.floor(Math.random() * 1e6),
      aspectRatio: "16:9",
      captionsEnabled: false,
      captionStyle: "minimal",
      captionPosition: "bottom",
    },
  });
}

async function render(id: string, user = owner) {
  const view = (await listRenders(user, projectId)).renders.find((r) => r.id === id);
  if (!view) throw new Error("render not listed");
  return view;
}

async function settled(id: string, status: "SUCCEEDED" | "FAILED" = "SUCCEEDED") {
  return vi.waitFor(
    async () => {
      const view = await render(id);
      expect(view.status).toBe(status);
      return view;
    },
    { timeout: 60_000, interval: 300 },
  );
}

async function download(key: string): Promise<string> {
  const response = await fetch(await signViewUrl(key));
  expect(response.ok).toBe(true);
  const folder = mkdtempSync(path.join(tmpdir(), "clip-render-dl-"));
  const file = path.join(folder, path.basename(key));
  writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  return file;
}

const probe = (file: string) =>
  JSON.parse(
    execFileSync("ffprobe", [
      ...["-v", "error", "-print_format", "json", "-show_streams", "-show_format", file],
    ]).toString(),
  ) as {
    streams: { codec_type: string; codec_name: string; width?: number; height?: number }[];
    format: { duration: string; format_name: string };
  };

describe("clip rendering", () => {
  beforeAll(async () => {
    for (const id of [owner, stranger]) {
      await ensureUserProfile({ id, email: `${id}@test.invalid` });
      await grantPlan(id);
    }
    projectId = await uploadVideo(owner, makeVideo());
    await vi.waitFor(
      async () => {
        await listProjects(owner);
        expect(await getDb().project.findUnique({ where: { id: projectId } })).toMatchObject({
          status: "READY",
        });
      },
      { timeout: 45_000, interval: 250 },
    );
    const project = await getDb().project.findUniqueOrThrow({
      where: { id: projectId },
      include: { sourceVideo: true, compositions: true },
    });
    sourceKey = project.sourceVideo!.storageKey!;
    compositionId = project.compositions[0]!.id;
  });

  afterAll(async () => {
    for (const p of await getDb().project.findMany({
      where: { userId: { in: [owner, stranger] } },
    })) {
      if (!p.deletedAt && p.status !== "UPLOADING") await deleteProject(p.userId, p.id);
      await purgeProject(p.userId, p.id);
    }
    await getDb().user.deleteMany({ where: { id: { in: [owner, stranger] } } });
    await closeMediaQueue();
    await closeRedis();
    await getDb().$disconnect();
  });

  it("cuts a clip, checks it, stores it and only then calls it ready", async () => {
    const clip = await selection(3000, 9500, "The middle");
    const { renders } = await createRenders(owner, projectId, { selectionIds: [clip.id] });
    expect(renders).toHaveLength(1);

    const view = await settled(renders[0]!.id);
    expect(view).toMatchObject({
      status: "SUCCEEDED",
      progress: 100,
      error: null,
      videoCodec: "h264",
      audioCodec: "aac",
      width: 320,
      height: 180,
      startMs: 3000,
      endMs: 9500,
      selectionId: clip.id,
      outOfDate: false,
    });
    expect(view.durationMs).toBeGreaterThan(6300);
    expect(view.durationMs).toBeLessThan(6700);
    expect(view.playbackUrl).toBe(`/api/projects/${projectId}/renders/${view.id}/video`);
    expect(view.thumbnailUrl).toMatch(/\/thumbnail$/);
    expect(view.log.map((entry) => entry.message).join("\n")).toMatch(/Checks passed/);

    // The stored files are what the record says, and are really playable.
    const stored = await getDb().clipRender.findUniqueOrThrow({ where: { id: view.id } });
    expect(await objectSize(stored.storageKey!)).toBe(Number(stored.sizeBytes));
    expect(await objectSize(stored.thumbnailKey!)).toBeGreaterThan(200);
    const file = await download(stored.storageKey!);
    const info = probe(file);
    expect(info.format.format_name).toContain("mp4");
    expect(Number(info.format.duration)).toBeCloseTo(6.5, 1);
    expect(info.streams.map((s) => s.codec_name).sort()).toEqual(["aac", "h264"]);
    const thumbnail = readFileSync(await download(stored.thumbnailKey!));
    expect([...thumbnail.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);

    expect(await getRenderFile(owner, projectId, view.id, "video")).toMatchObject({
      key: stored.storageKey,
      downloadName: "The middle.mp4",
    });
  });

  it("reuses an identical render instead of cutting the same clip twice", async () => {
    const clip = await selection(1000, 5000, "Twice");
    const first = await createRenders(owner, projectId, { selectionIds: [clip.id] });
    const again = await createRenders(owner, projectId, { selectionIds: [clip.id] });
    expect(again.renders[0]).toMatchObject({ id: first.renders[0]!.id, reused: true });
    await settled(first.renders[0]!.id);
    const after = await createRenders(owner, projectId, { selectionIds: [clip.id] });
    expect(after.renders[0]).toMatchObject({ id: first.renders[0]!.id, reused: true });
    // Different settings are a different clip.
    const smaller = await createRenders(owner, projectId, {
      selectionIds: [clip.id],
      resolution: "480p",
      normalizeAudio: true,
    });
    expect(smaller.renders[0]!.id).not.toBe(first.renders[0]!.id);
    const view = await settled(smaller.renders[0]!.id);
    expect(view).toMatchObject({ resolution: "480p", normalizeAudio: true, audioNormalized: true });
    expect(view.height).toBe(180); // never upscaled
  });

  it("flags a rendered clip as out of date after it is trimmed again", async () => {
    const clip = await selection(2000, 6000, "Retrimmed");
    const { renders } = await createRenders(owner, projectId, { selectionIds: [clip.id] });
    await settled(renders[0]!.id);
    await getDb().clipSelection.update({ where: { id: clip.id }, data: { endMs: 7000 } });
    expect((await render(renders[0]!.id)).outOfDate).toBe(true);
  });

  it("refuses timestamps the video cannot satisfy, before queueing anything", async () => {
    const before = await getDb().clipRender.count();
    const past = await selection(18_000, 40_000, "Past the end");
    const beyond = await selection(25_000, 28_000, "Beyond");
    const tiny = await selection(4000, 4200, "Tiny");
    for (const clip of [past, beyond, tiny]) {
      await expect(
        createRenders(owner, projectId, { selectionIds: [clip.id] }),
      ).rejects.toMatchObject({
        status: 400,
      });
    }
    expect(await getDb().clipRender.count()).toBe(before);
  });

  it("rejects malformed requests", async () => {
    await expect(createRenders(owner, projectId, {})).rejects.toMatchObject({ status: 400 });
    await expect(
      createRenders(owner, projectId, { selectionIds: [randomUUID()], resolution: "8k" }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      createRenders(owner, projectId, { selectionIds: [randomUUID()] }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("keeps a preset from changing a clip that has no clean ending to cut at", async () => {
    // There is no transcript here, so nothing can end cleanly: the natural length is kept.
    const clip = await selection(0, 18_000, "Long");
    const { renders } = await createRenders(owner, projectId, {
      selectionIds: [clip.id],
      preset: 15,
    });
    expect(renders[0]!.fitNote).toMatch(/no transcript/);
    const view = await settled(renders[0]!.id);
    expect(view.endMs - view.startMs).toBe(18_000);
    expect(view.preset).toBe(15);
  });

  it("keeps one person's clips from another", async () => {
    const clip = await selection(1000, 3000, "Private");
    const { renders } = await createRenders(owner, projectId, { selectionIds: [clip.id] });
    const id = renders[0]!.id;
    await settled(id);

    await expect(listRenders(stranger, projectId)).rejects.toMatchObject({ status: 404 });
    await expect(
      createRenders(stranger, projectId, { selectionIds: [clip.id] }),
    ).rejects.toMatchObject({
      status: 404,
    });
    await expect(getRenderFile(stranger, projectId, id, "video")).rejects.toMatchObject({
      status: 404,
    });
    await expect(deleteRender(stranger, projectId, id)).rejects.toMatchObject({ status: 404 });
    await expect(retryRender(stranger, projectId, id)).rejects.toMatchObject({ status: 404 });
  });

  it("deletes a finished clip together with its files, but not while it is rendering", async () => {
    const clip = await selection(500, 2500, "Disposable");
    const { renders } = await createRenders(owner, projectId, { selectionIds: [clip.id] });
    const id = renders[0]!.id;
    await expect(deleteRender(owner, projectId, id)).rejects.toMatchObject({ status: 409 });
    await settled(id);
    const stored = await getDb().clipRender.findUniqueOrThrow({ where: { id } });

    await deleteRender(owner, projectId, id);
    expect(await objectSize(stored.storageKey!)).toBeNull();
    expect(await objectSize(stored.thumbnailKey!)).toBeNull();
    expect(await getDb().clipRender.findUnique({ where: { id } })).toBeNull();
  });

  it("reports a failed job, explains it, and fails again on retry while the cause remains", async () => {
    const clip = await selection(2000, 5000, "Doomed");
    // The original is gone from storage: no amount of retrying can cut it.
    await deleteObject(sourceKey);
    const { renders } = await createRenders(owner, projectId, { selectionIds: [clip.id] });
    const id = renders[0]!.id;

    const failed = await settled(id, "FAILED");
    expect(failed.error).toMatchObject({ code: "source_missing" });
    expect(failed.error!.message).toMatch(/could not be found/);
    expect(failed.playbackUrl).toBeNull();
    expect(failed.log.some((entry) => entry.level === "error")).toBe(true);
    await expect(getRenderFile(owner, projectId, id, "video")).rejects.toMatchObject({
      status: 404,
    });
    expect(await getDb().clipRender.findUniqueOrThrow({ where: { id } })).toMatchObject({
      storageKey: null,
      thumbnailKey: null,
    });

    await retryRender(owner, projectId, id);
    expect((await getDb().clipRender.findUniqueOrThrow({ where: { id } })).attempt).toBe(2);
    await settled(id, "FAILED");
    await expect(retryRender(owner, projectId, id)).resolves.toBeUndefined();
    await settled(id, "FAILED");

    // A clip that is not failed cannot be retried.
    const other = await getDb().clipRender.findFirstOrThrow({ where: { status: "SUCCEEDED" } });
    await expect(retryRender(owner, projectId, other.id)).rejects.toMatchObject({ status: 409 });

    await deleteRender(owner, projectId, id);
    expect((await listRenders(owner, projectId)).renders.some((r) => r.id === id)).toBe(false);
  });
});

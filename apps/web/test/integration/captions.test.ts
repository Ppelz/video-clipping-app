/**
 * Captions and social formats end to end: settings saved on a clip, the render service, the
 * queue, the processor with real FFmpeg, storage and PostgreSQL. The processor's own tests read
 * pixels to check timing, position and crops in detail; this proves the settings saved in the
 * editor are the ones that reach the exported file.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CAPTION_PRESETS } from "@clipping/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createRenders,
  getRender,
  listRenders,
  removeExpiredPreviews,
} from "@/server/clips/service";
import { getDb } from "@/server/db";
import { deleteProject, listProjects, purgeProject } from "@/server/projects/service";
import { saveClips } from "@/server/projects/clips";
import { closeMediaQueue } from "@/server/queue";
import { closeRedis } from "@/server/redis";
import { objectSize, signViewUrl } from "@/server/storage";
import { ensureUserProfile } from "@/server/users";
import { uploadVideo, grantPlan } from "./helpers";

const owner = randomUUID();
let projectId: string;
let sourceVideoId: string;
let compositionId: string;

/** A dark picture with a bright frame number-free pattern, so captions are easy to see. */
function makeVideo(): Buffer {
  const folder = mkdtempSync(path.join(tmpdir(), "clip-captions-"));
  const file = path.join(folder, "talk.mp4");
  try {
    execFileSync("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", "color=c=0x202020:s=640x360:r=25:d=20"],
      ...["-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000", "-t", "20"],
      ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast", "-c:a", "aac"],
      ...["-shortest", file],
    ]);
    return readFileSync(file);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const WORDS = [
  ["Growth", 5000, 5600],
  ["is", 5600, 5800],
  ["the", 5800, 6000],
  ["whole", 6000, 6500],
  ["game", 6500, 7200],
] as const;

async function insertTranscript() {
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
      words: WORDS.map(([text, startMs, endMs]) => ({ text: text.toLowerCase(), startMs, endMs })),
    },
  });
}

async function save(extra: Record<string, unknown> = {}, title = "Hook") {
  const composition = await getDb().clipComposition.findUniqueOrThrow({
    where: { id: compositionId },
  });
  const saved = await saveClips(owner, {
    projectId,
    version: composition.version,
    clips: [
      {
        title,
        startMs: 4000,
        endMs: 10_000,
        aspectRatio: "9:16",
        captionsEnabled: true,
        captionStyle: "karaoke",
        captionPosition: "bottom",
        selected: true,
        ...extra,
      },
    ],
  });
  return saved.clips[0]!;
}

async function settled(id: string, status: "SUCCEEDED" | "FAILED" = "SUCCEEDED") {
  return vi.waitFor(
    async () => {
      const view = await getRender(owner, projectId, id);
      expect(view.status).toBe(status);
      return view;
    },
    { timeout: 90_000, interval: 400 },
  );
}

async function download(key: string): Promise<string> {
  const response = await fetch(await signViewUrl(key));
  expect(response.ok).toBe(true);
  const folder = mkdtempSync(path.join(tmpdir(), "clip-captions-dl-"));
  const file = path.join(folder, "clip.mp4");
  writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  return file;
}

/** The picture at one moment as grey values. */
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

const probeSize = (file: string) => {
  const [width, height] = execFileSync("ffprobe", [
    ...["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height"],
    ...["-of", "csv=p=0", file],
  ])
    .toString()
    .trim()
    .split(",")
    .map(Number);
  return { width: width!, height: height! };
};

describe("captions and social formats", () => {
  beforeAll(async () => {
    await ensureUserProfile({ id: owner, email: `${owner}@test.invalid` });
    await grantPlan(owner);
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
    sourceVideoId = project.sourceVideo!.id;
    compositionId = project.compositions[0]!.id;
  });

  afterAll(async () => {
    for (const p of await getDb().project.findMany({ where: { userId: owner } })) {
      if (!p.deletedAt && p.status !== "UPLOADING") await deleteProject(p.userId, p.id);
      await purgeProject(p.userId, p.id);
    }
    await getDb().user.deleteMany({ where: { id: owner } });
    await closeMediaQueue();
    await closeRedis();
    await getDb().$disconnect();
  });

  it("refuses captions for a video that has no transcript, and says what to do", async () => {
    const clip = await save();
    await expect(createRenders(owner, projectId, { selectionIds: [clip.id] })).rejects.toThrow(
      /transcript/i,
    );
    expect(await getDb().clipRender.count({ where: { sourceVideoId } })).toBe(0);
    // The same clip without captions is fine: nothing needs a transcript.
    const quiet = await save({ captionsEnabled: false });
    const { renders } = await createRenders(owner, projectId, { selectionIds: [quiet.id] });
    const done = await settled(renders[0]!.id);
    expect(done).toMatchObject({ captionCues: 0 });
    expect(done.format).toMatchObject({ aspect: "9:16", captionPreset: null });
  });

  it("saves custom caption settings and keeps the preset and position columns in step", async () => {
    const custom = {
      ...CAPTION_PRESETS["bold-creator"],
      color: "#00FF00",
      position: "top" as const,
      offsetPct: 4,
      keywords: ["growth"],
    };
    const clip = await save({
      captionSettings: custom,
      framing: { reframe: "blur", focusX: 0.5, focusY: 0.3 },
    });
    expect(clip).toMatchObject({ captionStyle: "bold-creator", captionPosition: "top" });
    expect(clip.captionSettings).toMatchObject({ color: "#00FF00", keywords: ["growth"] });
    expect(clip.framing).toMatchObject({ reframe: "blur", focusY: 0.3 });
  });

  it("rejects settings that are out of range, from an unknown font, or incomplete", async () => {
    const bad = { ...CAPTION_PRESETS.minimal };
    for (const change of [{ font: "Papyrus" }, { sizePct: 50 }, { color: "red" }, { mode: "x" }]) {
      await expect(save({ captionSettings: { ...bad, ...change } })).rejects.toMatchObject({
        status: 400,
      });
    }
    await expect(
      save({ framing: { reframe: "zoom", focusX: 0, focusY: 0 } }),
    ).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      createRenders(owner, projectId, { selectionIds: [randomUUID()], captionPreset: "neon" }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("exports the saved framing and captions in the actual file", async () => {
    await insertTranscript();
    const clip = await save({
      captionSettings: {
        ...CAPTION_PRESETS["highlighted-words"],
        position: "middle",
        offsetPct: 0,
        sizePct: 9,
      },
      framing: { reframe: "center", focusX: 0.5, focusY: 0.5 },
    });
    const { renders } = await createRenders(owner, projectId, { selectionIds: [clip.id] });
    const view = await settled(renders[0]!.id);
    expect(view).toMatchObject({ framingUsed: "center" });
    expect(view.captionCues).toBeGreaterThan(0);
    expect(view.format).toMatchObject({ aspect: "9:16", captionPreset: "highlighted-words" });
    const { width, height } = view;
    expect(height! / width!).toBeCloseTo(16 / 9, 1);

    // The same clip without captions, to see what the captions changed.
    const plain = await save({
      captionsEnabled: false,
      captionSettings: { ...CAPTION_PRESETS["highlighted-words"], position: "middle", sizePct: 9 },
    });
    const second = await createRenders(owner, projectId, { selectionIds: [plain.id] });
    const without = await settled(second.renders[0]!.id);
    expect(without.captionCues).toBe(0);

    const withFile = await download(
      (
        await getDb().clipRender.findUniqueOrThrow({
          where: { id: view.id },
        })
      ).storageKey!,
    );
    const withoutFile = await download(
      (
        await getDb().clipRender.findUniqueOrThrow({
          where: { id: without.id },
        })
      ).storageKey!,
    );
    expect(probeSize(withFile)).toEqual({ width, height });
    expect(probeSize(withoutFile)).toEqual({ width, height });
    // "Growth is the whole game" is spoken from 5.0 s: clip time 1.0 s to 3.2 s.
    expect(difference(frame(withFile, 1.5), frame(withoutFile, 1.5))).toBeGreaterThan(1);
    expect(difference(frame(withFile, 0.5), frame(withoutFile, 0.5))).toBeLessThan(0.01);
    expect(difference(frame(withFile, 4.5), frame(withoutFile, 4.5))).toBeLessThan(0.01);
  });

  it("treats a different format as a different render and an identical one as the same", async () => {
    const clip = await save({
      captionSettings: { ...CAPTION_PRESETS.podcast },
      framing: { reframe: "center", focusX: 0.5, focusY: 0.5 },
    });
    const first = await createRenders(owner, projectId, { selectionIds: [clip.id] });
    const again = await createRenders(owner, projectId, { selectionIds: [clip.id] });
    expect(again.renders[0]).toMatchObject({ id: first.renders[0]!.id, reused: true });
    await settled(first.renders[0]!.id);

    const changed = await save({
      captionSettings: { ...CAPTION_PRESETS.podcast, sizePct: 5 },
      framing: { reframe: "center", focusX: 0.5, focusY: 0.5 },
    });
    const different = await createRenders(owner, projectId, { selectionIds: [changed.id] });
    expect(different.renders[0]).toMatchObject({ reused: false });
    expect(different.renders[0]!.id).not.toBe(first.renders[0]!.id);
    await settled(different.renders[0]!.id);
  });

  it("makes a short preview through the real pipeline, hides it, and replaces it with the next", async () => {
    const clip = await save({ endMs: 14_000, captionSettings: { ...CAPTION_PRESETS.karaoke } });
    const first = await createRenders(owner, projectId, {
      selectionIds: [clip.id],
      preview: true,
      previewFromMs: 5000,
    });
    const view = await settled(first.renders[0]!.id);
    expect(view.preview).toBe(true);
    expect(view.durationMs).toBeLessThanOrEqual(6200);
    expect(view.startMs).toBe(5000);
    expect(view.captionCues).toBeGreaterThan(0);
    expect(Math.min(view.width!, view.height!)).toBeLessThanOrEqual(480);
    expect((await listRenders(owner, projectId)).renders.map((r) => r.id)).not.toContain(view.id);

    const stored = await getDb().clipRender.findUniqueOrThrow({ where: { id: view.id } });
    const second = await createRenders(owner, projectId, {
      selectionIds: [clip.id],
      preview: true,
      previewFromMs: 7000,
    });
    await settled(second.renders[0]!.id);
    expect(await getDb().clipRender.findUnique({ where: { id: view.id } })).toBeNull();
    expect(await objectSize(stored.storageKey!)).toBeNull();

    // Previews are for one clip at a time.
    const other = await getDb().clipSelection.create({
      data: {
        compositionId,
        title: "Other",
        startMs: 1000,
        endMs: 9000,
        position: 99,
        aspectRatio: "9:16",
        captionsEnabled: false,
        captionStyle: "minimal",
        captionPosition: "bottom",
      },
    });
    await expect(
      createRenders(owner, projectId, { selectionIds: [clip.id, other.id], preview: true }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("removes previews nobody came back to", async () => {
    const clip = await save({ captionSettings: { ...CAPTION_PRESETS.minimal } });
    const { renders } = await createRenders(owner, projectId, {
      selectionIds: [clip.id],
      preview: true,
    });
    const view = await settled(renders[0]!.id);
    const row = await getDb().clipRender.findUniqueOrThrow({ where: { id: view.id } });
    await getDb().clipRender.update({
      where: { id: view.id },
      data: { createdAt: new Date(Date.now() - 3_600_000) },
    });
    await removeExpiredPreviews();
    expect(await getDb().clipRender.findUnique({ where: { id: view.id } })).toBeNull();
    expect(await objectSize(row.storageKey!)).toBeNull();
  });
});

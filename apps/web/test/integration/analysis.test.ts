/**
 * The analysis pipeline end to end: web service, queue, processor worker, FFmpeg, object
 * storage and PostgreSQL. The processor must be talking to the stand-in AI server
 * (apps/processor/tests/stub_ai_server.py); against real model names this file skips itself,
 * so it can never spend money. The answers are canned: this proves the plumbing, not the
 * quality of real suggestions.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getCapabilities } from "@/server/analysis/capabilities";
import { addSuggestionToClips, getAnalysis, startAnalysis } from "@/server/analysis/service";
import { getDb } from "@/server/db";
import { deleteProject, listProjects, purgeProject } from "@/server/projects/service";
import { listTranscriptSegments } from "@/server/projects/results";
import { closeMediaQueue } from "@/server/queue";
import { closeRedis } from "@/server/redis";
import { ensureUserProfile } from "@/server/users";
import { uploadVideo, grantPlan } from "./helpers";

const stubUrl = process.env.STUB_AI_URL ?? "http://127.0.0.1:8765";
const capabilities = await getCapabilities();
const usingStub = Boolean(
  capabilities?.transcription?.startsWith("stub-") && capabilities.llm?.startsWith("stub-"),
);

const owner = randomUUID();
const stranger = randomUUID();
let talk: Buffer;
let silent: Buffer;
let projectId: string;

function makeVideo(withAudio: boolean): Buffer {
  const folder = mkdtempSync(path.join(tmpdir(), "clip-analysis-"));
  const file = path.join(folder, "talk.mp4");
  try {
    execFileSync("ffmpeg", [
      ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=10"],
      ...(withAudio ? ["-f", "lavfi", "-i", "sine=frequency=330"] : []),
      ...["-t", "34", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast"],
      ...(withAudio ? ["-c:a", "aac", "-shortest"] : ["-an"]),
      file,
    ]);
    return readFileSync(file);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const calls = async () =>
  (await (await fetch(`${stubUrl}/__calls`)).json()) as Record<string, number>;
const setMoments = (status: number) =>
  fetch(`${stubUrl}/__mode`, { method: "POST", body: JSON.stringify({ moments: status }) });

/** What a person watching the page would see: status is advanced each time it is read. */
async function finished(id: string, status: "SUCCEEDED" | "FAILED" = "SUCCEEDED") {
  return vi.waitFor(
    async () => {
      await listProjects(owner);
      const view = await getAnalysis(owner, id);
      expect(view.latest?.status).toBe(status);
      return view;
    },
    { timeout: 60_000, interval: 300 },
  );
}

async function readyProject(data: Buffer, user = owner) {
  const id = await uploadVideo(user, data);
  await vi.waitFor(
    async () => {
      await listProjects(user);
      expect(
        await getDb().project.findUnique({ where: { id }, select: { status: true } }),
      ).toMatchObject({ status: "READY" });
    },
    { timeout: 45_000, interval: 250 },
  );
  return id;
}

describe.skipIf(!usingStub)("analysis pipeline", () => {
  beforeAll(async () => {
    talk = makeVideo(true);
    silent = makeVideo(false);
    await setMoments(200);
    for (const id of [owner, stranger]) {
      await ensureUserProfile({ id, email: `${id}@test.invalid` });
      await grantPlan(id);
    }
    projectId = await readyProject(talk);
  });

  afterAll(async () => {
    await setMoments(200);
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

  it("analyzes a finished upload by itself and saves ranked, valid suggestions", async () => {
    const view = await finished(projectId);
    const result = view.result!;
    expect(result).toMatchObject({ notice: null, language: "english" });
    expect(result.clips.length).toBeGreaterThanOrEqual(1);

    const source = await getDb().sourceVideo.findFirstOrThrow({
      where: { projectId },
      include: { metadata: true },
    });
    const duration = source.metadata!.durationMs;
    const scores = result.clips.map((clip) => clip.score!);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(result.clips.map((clip) => clip.rank)).toEqual(result.clips.map((_, i) => i + 1));
    for (const clip of result.clips) {
      expect(clip.startMs).toBeGreaterThanOrEqual(0);
      expect(clip.startMs).toBeLessThan(clip.endMs);
      expect(clip.endMs).toBeLessThanOrEqual(duration);
      expect(clip.endMs - clip.startMs).toBeGreaterThanOrEqual(view.defaults.minClipSeconds * 1000);
      expect(clip.endMs - clip.startMs).toBeLessThanOrEqual(view.defaults.maxClipSeconds * 1000);
      expect(clip.score).toBeGreaterThanOrEqual(0);
      expect(clip.score).toBeLessThanOrEqual(100);
      expect(clip.transcript).toBeTruthy();
      expect(clip.scores).toMatchObject({ hook: expect.any(Number) });
    }
    expect(result.clips[0]!.title).toBe("Stub clip 0 to 3");
    // The overlapping candidate is either dropped or says what it overlaps.
    for (const clip of result.clips.filter((c) => c.title === "Stub clip 2 to 5")) {
      expect(clip.overlapsRank).not.toBeNull();
    }

    const rows = await getDb().suggestedClip.findMany({
      where: { analysis: { sourceVideoId: source.id } },
    });
    expect(rows).toHaveLength(result.clips.length);
    expect(rows.every((row) => row.sourceVideoId === source.id)).toBe(true);
  });

  it("stores the transcript with sentence and word timing", async () => {
    const page = await listTranscriptSegments(owner, projectId, { limit: 50 });
    expect(page.items).toHaveLength(8);
    expect(page.items[0]).toMatchObject({ text: "Why do most products fail?", startMs: 0 });
    const stored = await getDb().transcriptSegment.findFirstOrThrow({
      where: { transcription: { sourceVideo: { projectId } } },
      orderBy: { position: "asc" },
    });
    expect(Array.isArray(stored.words) && stored.words.length).toBeGreaterThan(3);
    const transcription = await getDb().transcription.findFirstOrThrow({
      where: { sourceVideo: { projectId } },
    });
    expect(transcription).toMatchObject({ status: "SUCCEEDED", language: "english" });
  });

  it("records every model call with its cost", async () => {
    const usage = await getDb().aiUsage.findMany({ where: { projectId, userId: owner } });
    const operations = usage.map((row) => row.operation);
    expect(operations).toContain("transcription");
    expect(operations).toContain("moments");
    expect(usage.every((row) => Number(row.costUsd) > 0)).toBe(true);
    const view = await getAnalysis(owner, projectId);
    expect(view.cost.calls).toBe(usage.length);
    expect(view.cost.usd).toBeGreaterThan(0);
  });

  it("reruns from cache for free, and only asks the models again when told to", async () => {
    const before = await calls();
    const spent = (await getAnalysis(owner, projectId)).cost.calls;

    await startAnalysis(owner, projectId, {});
    const again = await finished(projectId);
    expect(again.result!.clips.length).toBeGreaterThanOrEqual(1);
    expect(await calls()).toEqual(before);
    expect(again.cost.calls).toBe(spent);

    await startAnalysis(owner, projectId, { fresh: true });
    await finished(projectId);
    const after = await calls();
    expect(after.moments).toBeGreaterThan(before.moments!);
    // The transcript is not paid for twice.
    expect(after.transcription).toBe(before.transcription);
    const runs = await getDb().videoAnalysis.count({ where: { sourceVideo: { projectId } } });
    expect(runs).toBeGreaterThanOrEqual(3);
  });

  it("applies the limits chosen for a run", async () => {
    await startAnalysis(owner, projectId, { maxClips: 1, minClipSeconds: 10, maxClipSeconds: 40 });
    const view = await finished(projectId);
    expect(view.result!.clips).toHaveLength(1);
  });

  it("refuses a second run while one is unfinished", async () => {
    const attempts = await Promise.allSettled([
      startAnalysis(owner, projectId, { fresh: true }),
      startAnalysis(owner, projectId, { fresh: true }),
      startAnalysis(owner, projectId, { fresh: true }),
    ]);
    const accepted = attempts.filter((attempt) => attempt.status === "fulfilled");
    const refused = attempts.filter((attempt) => attempt.status === "rejected");
    expect(accepted).toHaveLength(1);
    expect(refused).toHaveLength(2);
    expect(String((refused[0] as PromiseRejectedResult).reason)).toMatch(/already being analyzed/);
    const active = await getDb().videoAnalysis.count({
      where: { sourceVideo: { projectId }, status: { in: ["PENDING", "RUNNING"] } },
    });
    expect(active).toBeLessThanOrEqual(1);
    await finished(projectId);
  });

  it("rejects bad settings and videos that are not ready", async () => {
    await expect(
      startAnalysis(owner, projectId, { minClipSeconds: 100, maxClipSeconds: 50 }),
    ).rejects.toThrow(/clip settings/i);
    await expect(startAnalysis(owner, projectId, { nonsense: true })).rejects.toThrow(/Invalid/);
    const { id } = await (
      await import("@/server/projects/uploads")
    ).startUpload(owner, { title: "Not done", fileName: "a.mp4", sizeBytes: 10 });
    await expect(startAnalysis(owner, id, {})).rejects.toThrow(/not ready/);
  });

  it("keeps one person's analysis from another", async () => {
    const suggestion = (await getAnalysis(owner, projectId)).result!.clips[0]!;
    await expect(getAnalysis(stranger, projectId)).rejects.toThrow(/not found/);
    await expect(startAnalysis(stranger, projectId, {})).rejects.toThrow(/not found/);
    await expect(listTranscriptSegments(stranger, projectId)).rejects.toThrow(/not found/);
    await expect(addSuggestionToClips(stranger, projectId, suggestion.id)).rejects.toThrow(
      /not found/,
    );
    // Nor can a suggestion be borrowed into the stranger's own project.
    const theirs = await readyProject(silent, stranger);
    await expect(addSuggestionToClips(stranger, theirs, suggestion.id)).rejects.toThrow(
      /not found/,
    );
  });

  it("adds a suggestion to the clips once, however often it is asked", async () => {
    const suggestion = (await getAnalysis(owner, projectId)).result!.clips[0]!;
    const composition = await getDb().clipComposition.findFirstOrThrow({ where: { projectId } });
    await Promise.all([
      addSuggestionToClips(owner, projectId, suggestion.id),
      addSuggestionToClips(owner, projectId, suggestion.id),
    ]);
    await addSuggestionToClips(owner, projectId, suggestion.id);
    const clips = await getDb().clipSelection.findMany({
      where: { compositionId: composition.id, suggestedClipId: suggestion.id },
    });
    expect(clips).toHaveLength(1);
    expect(clips[0]).toMatchObject({
      title: suggestion.title,
      startMs: suggestion.startMs,
      endMs: suggestion.endMs,
      selected: true,
    });
    const view = await getAnalysis(owner, projectId);
    expect(view.result!.clips.find((clip) => clip.id === suggestion.id)!.added).toBe(true);
  });

  it("reports a failed run, keeps the earlier suggestions, and recovers on the next run", async () => {
    await setMoments(401);
    await startAnalysis(owner, projectId, { fresh: true });
    const failed = await finished(projectId, "FAILED");
    expect(failed.latest!.errorMessage).toMatch(/refused the API key/);
    expect(failed.result!.clips.length).toBeGreaterThanOrEqual(1);

    await setMoments(200);
    await startAnalysis(owner, projectId, { fresh: true });
    const recovered = await finished(projectId);
    expect(recovered.latest!.errorMessage).toBeNull();
  });

  it("spends nothing on a video with no audio", async () => {
    const id = await readyProject(silent);
    const before = await calls();
    const view = await finished(id);
    expect(view.result).toMatchObject({ notice: "no_audio", clips: [] });
    expect(await calls()).toEqual(before);
    expect(view.cost.calls).toBe(0);
  });
});

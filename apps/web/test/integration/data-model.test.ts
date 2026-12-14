/** Relationships, constraints, isolation and pagination against the real database. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getDb } from "@/server/db";
import { setClipSelected, saveClips } from "@/server/projects/clips";
import * as compositions from "@/server/projects/compositions";
import * as results from "@/server/projects/results";
import * as projects from "@/server/projects/service";
import { startUpload } from "@/server/projects/uploads";
import { ensureUserProfile } from "@/server/users";

const owner = randomUUID();
const stranger = randomUUID();
const db = () => getDb();
const email = (id: string) => `${id}@test.invalid`;

let projectId: string;
let sourceVideoId: string;
let compositionId: string;
let suggestionId: string;
let selectionId: string;

const clip = {
  title: "A",
  startMs: 0,
  endMs: 1000,
  aspectRatio: "9:16",
  captionsEnabled: false,
  captionStyle: "minimal",
  captionPosition: "bottom",
  selected: true,
} as const;

/** A ready project with one row in every result table. Rows are test data only. */
beforeAll(async () => {
  // Concurrent first requests must not collide.
  await Promise.all(
    [owner, owner, owner, stranger].map((id) => ensureUserProfile({ id, email: email(id) })),
  );
  projectId = (await startUpload(owner, { title: "Model", fileName: "a.mp4", sizeBytes: 10 })).id;
  const project = await projects.getProject(owner, projectId);
  ({ sourceVideoId, compositionId } = project);
  await db().project.update({ where: { id: projectId }, data: { status: "READY" } });
  await db().videoMetadata.create({
    data: { sourceVideoId, durationMs: 60_000, width: 16, height: 9, videoCodec: "h264" },
  });

  const transcription = await db().transcription.create({
    data: {
      sourceVideoId,
      status: "SUCCEEDED",
      segments: {
        create: [0, 1, 2].map((position) => ({
          position,
          startMs: position * 1000,
          endMs: position * 1000 + 900,
          text: `segment ${position}`,
        })),
      },
    },
  });
  const analysis = await db().videoAnalysis.create({
    data: {
      sourceVideoId,
      transcriptionId: transcription.id,
      status: "SUCCEEDED",
      suggestions: {
        create: [1, 2].map((rank) => ({
          sourceVideoId,
          rank,
          title: `S${rank}`,
          startMs: 0,
          endMs: 5000,
        })),
      },
    },
    include: { suggestions: { orderBy: { rank: "asc" } } },
  });
  suggestionId = analysis.suggestions[0]!.id;
  // A second analysis of the same video: one source can have several.
  await db().videoAnalysis.create({ data: { sourceVideoId, status: "FAILED" } });

  selectionId = (
    await db().clipSelection.create({
      data: { ...clip, compositionId, suggestedClipId: suggestionId, position: 0 },
    })
  ).id;
  await db().export.createMany({
    data: [1, 2].map((n) => ({
      compositionId,
      resolution: "1080p",
      compositionVersion: 0,
      requestHash: `fixture-${n}`,
    })),
  });
});

afterAll(async () => {
  await db().user.deleteMany({ where: { id: { in: [owner, stranger] } } });
  await db().$disconnect();
});

describe("user records", () => {
  it("creates one profile and one free subscription per user", async () => {
    const user = await db().user.findUniqueOrThrow({
      where: { id: owner },
      include: { profile: true, subscription: true },
    });
    expect(user.profile).toMatchObject({ defaultAspectRatio: "9:16", defaultCaptions: true });
    expect(user.subscription).toMatchObject({ plan: "FREE", status: "ACTIVE" });
  });

  it("follows an email change from the identity provider", async () => {
    await ensureUserProfile({ id: stranger, email: "new@test.invalid" });
    expect((await db().user.findUniqueOrThrow({ where: { id: stranger } })).email).toBe(
      "new@test.invalid",
    );
  });
});

describe("relationships", () => {
  it("links source, analyses, suggestions, selections and exports", async () => {
    const source = await db().sourceVideo.findUniqueOrThrow({
      where: { projectId },
      include: { analyses: { include: { suggestions: true } }, transcriptions: true },
    });
    expect(source.analyses).toHaveLength(2);
    expect(source.analyses.flatMap((a) => a.suggestions)).toHaveLength(2);
    const composition = await db().clipComposition.findUniqueOrThrow({
      where: { id: compositionId },
      include: { selections: { include: { suggestedClip: true } }, exports: true },
    });
    expect(composition.selections[0]!.suggestedClip!.id).toBe(suggestionId);
    expect(composition.exports).toHaveLength(2);
  });

  it("allows one source video per project", async () => {
    await expect(
      db().sourceVideo.create({ data: { projectId, fileName: "b.mp4", sizeBytes: 1 } }),
    ).rejects.toThrow();
  });

  it.each([
    ["a clip that ends before it starts", () => ({ startMs: 500, endMs: 100 })],
    ["a negative start", () => ({ startMs: -1, endMs: 100 })],
  ])("refuses %s in the database", async (_, range) => {
    await expect(
      db().clipSelection.create({ data: { ...clip, ...range(), compositionId, position: 9 } }),
    ).rejects.toThrow();
  });

  it("refuses rows without a parent", async () => {
    await expect(
      db().export.create({
        data: { compositionId: randomUUID(), resolution: "1080p", compositionVersion: 0 },
      }),
    ).rejects.toThrow();
  });

  it("has row level security on every table", async () => {
    const open = await db().$queryRaw<{ relname: string }[]>`
      SELECT relname::text FROM pg_class
      WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace AND NOT relrowsecurity`;
    expect(open).toEqual([]);
  });
});

describe("compositions", () => {
  it("keeps several per project, edits them separately and never removes the last", async () => {
    const second = await compositions.createComposition(owner, projectId, "Short version");
    await saveClips(owner, {
      projectId,
      compositionId: second.id,
      version: 0,
      clips: [clip],
    });
    const list = await compositions.listCompositions(owner, projectId);
    expect(list.items.map((c) => c._count.selections)).toEqual([1, 1]);
    // A clip id from one composition cannot be written into another.
    await expect(
      saveClips(owner, {
        projectId,
        compositionId: second.id,
        version: 1,
        clips: [{ ...clip, id: selectionId }],
      }),
    ).rejects.toThrow(/elsewhere/);

    await compositions.deleteComposition(owner, second.id);
    expect((await compositions.listCompositions(owner, projectId)).items).toHaveLength(1);
    await expect(compositions.deleteComposition(owner, compositionId)).rejects.toThrow(
      /at least one/,
    );
  });
});

describe("pagination", () => {
  it("walks every row once, in order", async () => {
    const first = await results.listTranscriptSegments(owner, projectId, { limit: 2 });
    const rest = await results.listTranscriptSegments(owner, projectId, {
      limit: 2,
      cursor: first.nextCursor!,
    });
    expect([...first.items, ...rest.items].map((s) => s.position)).toEqual([0, 1, 2]);
    expect(rest.nextCursor).toBeNull();

    expect((await results.listSuggestedClips(owner, projectId)).items.map((s) => s.rank)).toEqual([
      1, 2,
    ]);
    const exports = await results.listExports(owner, projectId, { limit: 1 });
    expect(exports.items).toHaveLength(1);
    expect(exports.nextCursor).toBeTruthy();
  });

  it("does not use another user's cursor to reveal rows", async () => {
    const mine = await projects.listProjects(owner);
    const theirs = await projects.listProjects(stranger, { cursor: mine.items[0]!.id });
    expect(theirs.items).toEqual([]);
  });
});

describe("isolation", () => {
  it("hides every read and write from another user", async () => {
    // Thunks, so each rejection has a handler as soon as its promise exists.
    for (const attempt of [
      () => results.listTranscriptSegments(stranger, projectId),
      () => results.listSuggestedClips(stranger, projectId),
      () => results.listExports(stranger, projectId),
      () => results.listProcessingJobs(stranger, projectId),
      () => compositions.listCompositions(stranger, projectId),
      () => compositions.createComposition(stranger, projectId, "x"),
      () => compositions.deleteComposition(stranger, compositionId),
      () => setClipSelected(stranger, selectionId, false),
      () => projects.restoreProject(stranger, projectId),
      () => projects.purgeProject(stranger, projectId),
    ]) {
      await expect(attempt()).rejects.toThrow(/not found/);
    }
  });
});

describe("deletion", () => {
  it("soft deletes, restores, then purges while keeping the usage ledger", async () => {
    await db().usageRecord.create({
      data: {
        userId: owner,
        projectId,
        kind: "VIDEO_MS",
        quantity: 60_000,
        idempotencyKey: `video:${projectId}`,
      },
    });
    await expect(projects.purgeProject(owner, projectId)).rejects.toThrow(/Delete the project/);

    await projects.deleteProject(owner, projectId);
    await expect(projects.getProject(owner, projectId)).rejects.toThrow(/not found/);
    await expect(results.listExports(owner, projectId)).rejects.toThrow(/not found/);
    await expect(setClipSelected(owner, selectionId, false)).rejects.toThrow(/not found/);
    expect((await projects.listProjects(owner)).items).toEqual([]);
    expect((await projects.listProjects(owner, { deleted: true })).items).toHaveLength(1);
    expect(await projects.getUsage(owner)).toMatchObject({ projects: 0, clips: 0 });

    await projects.restoreProject(owner, projectId);
    expect((await projects.getProject(owner, projectId)).clips).toHaveLength(1);

    await projects.deleteProject(owner, projectId);
    await projects.purgeProject(owner, projectId);
    expect(await db().sourceVideo.count({ where: { id: sourceVideoId } })).toBe(0);
    expect(await db().clipSelection.count({ where: { id: selectionId } })).toBe(0);
    expect(await db().export.count({ where: { compositionId } })).toBe(0);
    expect(await db().suggestedClip.count({ where: { id: suggestionId } })).toBe(0);
    const ledger = await db().usageRecord.findMany({ where: { userId: owner } });
    expect(ledger).toMatchObject([{ projectId: null, quantity: 60_000n }]);
    expect((await projects.getUsage(owner)).videoMs).toBe(60_000);
  });

  it("removes all of a user's records with the user", async () => {
    await db().user.delete({ where: { id: owner } });
    for (const count of [
      db().profile.count({ where: { userId: owner } }),
      db().subscription.count({ where: { userId: owner } }),
      db().usageRecord.count({ where: { userId: owner } }),
    ]) {
      expect(await count).toBe(0);
    }
  });
});

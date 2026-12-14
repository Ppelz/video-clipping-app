import "server-only";
import { saveClipsSchema } from "@clipping/shared";
import { Prisma } from "@/generated/prisma/client";
import { assertSaveAllowed, getEntitlements } from "../billing/entitlements";
import { getDb } from "../db";
import { AppError, notFound } from "../errors";
import { getProject } from "./service";

const changedElsewhere = () =>
  new AppError("conflict", "These clips changed elsewhere. Reload and try again.", 409);

/** Replaces a composition's ordered clip list atomically and returns the new version. */
export async function saveClips(userId: string, input: unknown) {
  const parsed = saveClipsSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError("invalid_request", parsed.error.issues[0]?.message ?? "Invalid clips.", 400);
  }
  const { projectId, version, clips } = parsed.data;
  const project = await getProject(userId, projectId);
  if (project.status !== "READY" || !project.durationMs) {
    throw new AppError("conflict", "The video is not ready for editing yet.", 409);
  }
  const duration = project.durationMs;
  if (clips.some((clip) => clip.endMs > duration)) {
    throw new AppError("invalid_request", "A clip ends after the video does.", 400);
  }
  const compositionId = parsed.data.compositionId ?? project.compositionId;
  const owned = {
    id: compositionId,
    deletedAt: null,
    project: { id: projectId, userId, deletedAt: null },
  };

  const entitlements = await getEntitlements(userId);
  return getDb().$transaction(async (tx) => {
    const composition = await tx.clipComposition.findFirst({
      where: owned,
      include: { selections: { select: { id: true, captionSettings: true, framing: true } } },
    });
    if (!composition) throw notFound();

    assertSaveAllowed(
      entitlements,
      clips,
      new Map(composition.selections.map((clip) => [clip.id, clip])),
    );

    // An id may only refer to a clip of this composition.
    const existing = new Set(composition.selections.map((clip) => clip.id));
    const kept = clips.flatMap((clip) => (clip.id ? [clip.id] : []));
    if (kept.some((id) => !existing.has(id)) || new Set(kept).size !== kept.length) {
      throw changedElsewhere();
    }

    const claimed = await tx.clipComposition.updateMany({
      where: { ...owned, version },
      data: { version: { increment: 1 } },
    });
    if (claimed.count === 0) throw changedElsewhere();

    await tx.clipSelection.deleteMany({ where: { compositionId, id: { notIn: kept } } });
    for (const [position, { id, captionSettings, framing, ...rest }] of clips.entries()) {
      // Customised caption settings are stored whole. The preset and position columns follow
      // them so every screen that reads those two still shows the truth.
      const data = {
        ...rest,
        ...(captionSettings
          ? { captionStyle: captionSettings.preset, captionPosition: captionSettings.position }
          : {}),
        captionSettings:
          captionSettings === undefined ? undefined : (captionSettings ?? Prisma.DbNull),
        framing: framing === undefined ? undefined : (framing ?? Prisma.DbNull),
      };
      if (id) {
        await tx.clipSelection.update({
          where: { id, compositionId },
          data: { ...data, position },
        });
      } else {
        await tx.clipSelection.create({ data: { ...data, position, compositionId } });
      }
    }
    return {
      version: version + 1,
      clips: await tx.clipSelection.findMany({
        where: { compositionId },
        orderBy: { position: "asc" },
      }),
    };
  });
}

export async function setClipSelected(userId: string, clipId: string, selected: boolean) {
  await getDb().$transaction(async (tx) => {
    const clip = await tx.clipSelection.findFirst({
      where: { id: clipId, composition: { deletedAt: null, project: { userId, deletedAt: null } } },
    });
    if (!clip) throw new AppError("not_found", "That clip was not found.", 404);
    await tx.clipSelection.update({ where: { id: clipId }, data: { selected } });
    // Invalidates an editor opened before this change.
    await tx.clipComposition.update({
      where: { id: clip.compositionId },
      data: { version: { increment: 1 } },
    });
  });
}

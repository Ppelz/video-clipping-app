import "server-only";
import { compositionTitleSchema } from "@clipping/shared";
import { z } from "zod";
import { getDb } from "../db";
import { AppError, notFound } from "../errors";
import { pageArgs, toPage, type PageInput } from "../pagination";
import { getProject } from "./service";

export async function listCompositions(userId: string, projectId: string, page?: PageInput) {
  await getProject(userId, projectId);
  const { limit, args } = pageArgs(page);
  const rows = await getDb().clipComposition.findMany({
    where: { projectId, deletedAt: null, project: { userId } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    include: { _count: { select: { selections: true, exports: true } } },
    ...args,
  });
  return toPage(rows, limit);
}

export async function createComposition(userId: string, projectId: string, title: string) {
  const parsed = compositionTitleSchema.safeParse(title);
  if (!parsed.success) {
    throw new AppError("invalid_request", "Give the composition a name up to 120 characters.", 400);
  }
  await getProject(userId, projectId);
  return getDb().clipComposition.create({ data: { projectId, title: parsed.data } });
}

/** Soft delete. A project always keeps at least one composition. */
export async function deleteComposition(userId: string, compositionId: string) {
  if (!z.uuid().safeParse(compositionId).success) throw notFound();
  await getDb().$transaction(
    async (tx) => {
      const composition = await tx.clipComposition.findFirst({
        where: { id: compositionId, deletedAt: null, project: { userId, deletedAt: null } },
      });
      if (!composition) throw notFound();
      const live = await tx.clipComposition.count({
        where: { projectId: composition.projectId, deletedAt: null },
      });
      if (live <= 1) {
        throw new AppError("conflict", "A project needs at least one composition.", 409);
      }
      await tx.clipComposition.update({
        where: { id: compositionId },
        data: { deletedAt: new Date() },
      });
    },
    // Stops two concurrent deletes from removing the last two.
    { isolationLevel: "Serializable" },
  );
}

import "server-only";
import { assertCanStartUpload } from "../billing/entitlements";
import { withUserLock } from "../billing/lock";
import { randomUUID } from "node:crypto";
import {
  CONTENT_TYPES,
  createProjectSchema,
  fileExtension,
  uploadProblem,
  type UploadExtension,
} from "@clipping/shared";
import { z } from "zod";
import { getDb } from "../db";
import { AppError } from "../errors";
import * as storage from "../storage";
import { getProject, maxUploadBytes, trySync } from "./service";
import { looksLikeVideo, planParts } from "./verify";

/** How many part URLs one request may ask for. */
export const MAX_SIGNED_PARTS = 20;

const invalidRequest = (message: string) => new AppError("invalid_request", message, 400);

/** Creates the project and opens a multipart upload for the browser to fill. */
export async function startUpload(userId: string, input: unknown) {
  const parsed = createProjectSchema.safeParse(input);
  if (!parsed.success) throw invalidRequest(parsed.error.issues[0]?.message ?? "Invalid input.");
  const { title, fileName, sizeBytes, contentType } = parsed.data;
  const problem = uploadProblem(
    { name: fileName, size: sizeBytes, type: contentType },
    maxUploadBytes(),
  );
  if (problem) throw invalidRequest(problem);

  return withUserLock(userId, async () => {
    // Plan limits are checked under the lock, so two uploads started together cannot both squeeze in.
    await assertCanStartUpload(userId, sizeBytes);
    const id = randomUUID();
    const extension = fileExtension(fileName) as UploadExtension;
    // A random name, so a key can never be guessed or reused.
    const storageKey = `${storage.projectFolder(userId, id)}/${randomUUID()}.${extension}`;
    // The stored type comes from our table, not from what the client claims.
    const storedType = CONTENT_TYPES[extension];
    const uploadId = await storage.createMultipartUpload(storageKey, storedType);
    try {
      await getDb().project.create({
        data: {
          id,
          userId,
          title,
          sourceVideo: {
            create: {
              fileName,
              sizeBytes: BigInt(sizeBytes),
              contentType: storedType,
              storageKey,
              uploadId,
            },
          },
          compositions: { create: { title: "Main" } },
        },
      });
    } catch (error) {
      await storage.abortMultipartUpload(storageKey, uploadId);
      throw error;
    }
    const { partSize, partCount } = planParts(sizeBytes);
    return { id, partSize, partCount };
  });
}

async function openUpload(userId: string, id: string) {
  const project = await getProject(userId, id);
  const { storageKey, uploadId } = project;
  if (project.status !== "UPLOADING" || !storageKey || !uploadId) {
    throw new AppError("conflict", "This project has no upload in progress.", 409);
  }
  return { project, storageKey, uploadId, plan: planParts(Number(project.sizeBytes)) };
}

/** What the bucket already has, so a retry only sends what is missing. */
export async function getUploadState(userId: string, id: string) {
  const { storageKey, uploadId, plan } = await openUpload(userId, id);
  const parts = await storage.listParts(storageKey, uploadId);
  return {
    partSize: plan.partSize,
    partCount: plan.partCount,
    uploaded: (parts ?? [])
      .filter((p) => p.size === plan.sizeOf(p.partNumber))
      .map((p) => p.partNumber),
  };
}

export async function signUploadParts(userId: string, id: string, input: unknown) {
  const { project, storageKey, uploadId, plan } = await openUpload(userId, id);
  const parsed = z
    .strictObject({
      partNumbers: z.array(z.int().min(1).max(plan.partCount)).min(1).max(MAX_SIGNED_PARTS),
    })
    .safeParse(input);
  if (!parsed.success) throw invalidRequest("Those part numbers are not part of this upload.");

  // Activity keeps the cleanup job from treating a long upload as abandoned.
  await getDb().project.updateMany({
    where: { id: project.id, userId },
    data: { updatedAt: new Date() },
  });
  return {
    urls: await Promise.all(
      parsed.data.partNumbers.map(async (partNumber) => ({
        partNumber,
        url: await storage.signPartUrl(storageKey, uploadId, partNumber, plan.sizeOf(partNumber)),
      })),
    ),
  };
}

const incomplete = () =>
  new AppError("upload_incomplete", "Some of the file didn't arrive. Retry the upload.", 409);

/**
 * Finishes an upload. The project only moves on after the stored object has been
 * checked for size and content. Safe to call again after a lost response.
 */
export async function completeUpload(userId: string, id: string): Promise<void> {
  const existing = await getProject(userId, id);
  if (existing.status !== "UPLOADING" && existing.sourcePath) return;

  const { project, storageKey, uploadId, plan } = await openUpload(userId, id);
  const size = Number(project.sizeBytes);

  const parts = await storage.listParts(storageKey, uploadId);
  if (parts) {
    const complete =
      parts.length === plan.partCount &&
      parts.every((p, i) => p.partNumber === i + 1 && p.size === plan.sizeOf(p.partNumber));
    if (!complete) throw incomplete();
    await storage.completeMultipartUpload(storageKey, uploadId, parts);
  }
  // With no open upload, an earlier call may have completed it: check the object itself.
  if ((await storage.objectSize(storageKey)) !== size) throw incomplete();

  if (!looksLikeVideo(await storage.readStart(storageKey, 16))) {
    await storage.deleteObject(storageKey);
    await getDb().project.deleteMany({ where: { id, userId, status: "UPLOADING" } });
    throw invalidRequest("That file isn't a video, whatever its name says. Nothing was saved.");
  }

  await getDb().$transaction(async (tx) => {
    const { count } = await tx.project.updateMany({
      where: { id, userId, status: "UPLOADING", deletedAt: null },
      data: { status: "PROCESSING" },
    });
    if (count === 0) return; // a concurrent call got there first
    await tx.sourceVideo.update({
      where: { projectId: id },
      data: { verifiedAt: new Date(), uploadId: null },
    });
    await tx.usageRecord.createMany({
      data: [
        {
          userId,
          projectId: id,
          kind: "UPLOAD_BYTES",
          quantity: BigInt(size),
          idempotencyKey: `upload:${id}`,
        },
      ],
      skipDuplicates: true,
    });
  });
  // Queues processing. If the queue is down, the maintenance run queues it later.
  await trySync(await getProject(userId, id));
}

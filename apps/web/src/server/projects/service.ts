import "server-only";
import {
  importJobPayloadSchema,
  importResultSchema,
  JOB_NAMES,
  parseJobFailure,
  processJobPayloadSchema,
  processResultSchema,
  type ExportResolution,
  type IngestErrorCode,
} from "@clipping/shared";
import { z } from "zod";
import { analysisJobId, autoAnalyze } from "../analysis/service";
import type { ProjectStatus } from "@/generated/prisma/enums";
import { assertVideoFits, jobPriority } from "../billing/entitlements";
import { getDb } from "../db";
import { getEnv } from "../env";
import { AppError, notFound } from "../errors";
import { pageArgs, toPage, type PageInput } from "../pagination";
import { getMediaQueue } from "../queue";
import {
  abortMultipartUpload,
  deleteFolder,
  deleteObject,
  objectSize,
  projectFolder,
} from "../storage";
import { recordJob } from "./jobs";
import {
  projectInclude,
  summaryInclude,
  toProjectSummary,
  toProjectView,
  type ProjectSummary,
  type ProjectView,
} from "./view";

export type { ProjectSummary, ProjectView };

// Every function takes the signed-in user's id and scopes its queries by it.

export const maxUploadBytes = () => getEnv().MAX_UPLOAD_MB * 1024 * 1024;

export const UNTITLED_IMPORT = "Imported video";

type AnyProject = ProjectView | ProjectSummary;
const jobIds = (p: { id: string; attempt: number }) => ({
  import: `import-${p.id}-${p.attempt}`,
  process: `process-${p.id}-${p.attempt}`,
});
/** Sites that limit requests need a longer pause than a crashed task does. */
const IMPORT_RETRY = { attempts: 4, backoff: { type: "exponential", delay: 30_000 } };

/** A live project owned by the user. Anything else is reported as not found. */
export async function getProject(userId: string, id: string): Promise<ProjectView> {
  // A malformed id is simply not found, rather than a database error.
  if (!z.uuid().safeParse(id).success) throw notFound();
  const project = await getDb().project.findFirst({
    where: { id, userId, deletedAt: null },
    include: projectInclude,
  });
  if (!project) throw notFound();
  return toProjectView(project);
}

export type JobPhase = "queued" | "working" | "retrying" | "unknown";

/**
 * The state of one pipeline step: queues it if it is missing, records it, and hands a
 * finished result or failure on.
 */
async function step(
  project: AnyProject,
  type: "IMPORT" | "PROCESS",
  jobId: string,
  enqueue: () => Promise<unknown>,
  onDone: (result: unknown) => Promise<void>,
): Promise<JobPhase | null> {
  let job = await getMediaQueue().getJob(jobId);
  if (!job) {
    await enqueue();
    await recordJob(project.id, type, jobId, "PENDING");
    return "queued";
  }
  const state = await job.getState();
  if (state === "completed" || state === "failed") {
    // It may have finished after it was read: read it again so the outcome is there.
    job = await getMediaQueue().getJob(jobId);
    if (!job) return "queued";
  }
  if (state === "completed") {
    await onDone(job.returnvalue);
    await recordJob(project.id, type, jobId, "SUCCEEDED");
    return null;
  }
  if (state === "failed") {
    const { code, message } = parseJobFailure(job.failedReason ?? "");
    await fail(project, code, message);
    await recordJob(project.id, type, jobId, "FAILED", message);
    return null;
  }
  if (state === "active") {
    await recordJob(project.id, type, jobId, "RUNNING");
    return "working";
  }
  return state === "delayed" ? "retrying" : "queued";
}

async function fail(project: AnyProject, errorCode: IngestErrorCode, errorMessage: string) {
  const { id, status, attempt } = project;
  await getDb().project.updateMany({
    where: { id, status, attempt },
    data: { status: "FAILED", errorCode, errorMessage },
  });
}

const usage = (
  project: AnyProject,
  kind: "UPLOAD_BYTES" | "VIDEO_MS",
  quantity: number,
  key: string,
) => ({
  data: [
    {
      userId: project.userId,
      projectId: project.id,
      kind,
      quantity: BigInt(quantity),
      idempotencyKey: `${key}:${project.id}`,
    },
  ],
  skipDuplicates: true,
});

/** A link was downloaded into storage: check the object, then move on to processing. */
async function acceptImport(project: AnyProject, result: unknown) {
  const { key, fileName, sizeBytes, contentType } = importResultSchema.parse(result);
  const { id, userId, attempt } = project;
  if (!key.startsWith(`${projectFolder(userId, id)}/`) || (await objectSize(key)) !== sizeBytes) {
    await fail(project, "download_failed", "The downloaded file couldn't be verified. Try again.");
    return;
  }
  const name = fileName.replace(/\.[^.]+$/, "").slice(0, 120);
  await getDb().$transaction(async (tx) => {
    const { count } = await tx.project.updateMany({
      where: { id, status: "IMPORTING", attempt },
      data: {
        status: "PROCESSING",
        ...(project.title === UNTITLED_IMPORT && name ? { title: name } : {}),
      },
    });
    if (count === 0) return;
    await tx.sourceVideo.update({
      where: { projectId: id },
      data: {
        storageKey: key,
        fileName,
        sizeBytes: BigInt(sizeBytes),
        contentType,
        verifiedAt: new Date(),
      },
    });
    await tx.usageRecord.createMany(usage(project, "UPLOAD_BYTES", sizeBytes, "upload"));
  });
}

/** Processing verified the video and made its images: save everything and mark it ready. */
async function acceptProcessing(project: AnyProject, result: unknown) {
  const { metadata, thumbnailKey, previewKeys } = processResultSchema.parse(result);
  const { id, attempt, sourceVideoId } = project;
  const { video, audio } = metadata;
  // Report dimensions as displayed, so phone video is not shown sideways.
  const sideways = Math.abs(video.rotation % 180) === 90;
  const durationMs = Math.round(metadata.durationSeconds * 1000);
  // Absurd bit rates would overflow the column, and mean nothing anyway.
  const rate = (value: number | null) => (value !== null && value < 2 ** 31 ? value : null);
  const values = {
    durationMs,
    width: sideways ? video.height : video.width,
    height: sideways ? video.width : video.height,
    frameRate: video.frameRate,
    videoCodec: video.codec,
    audioCodec: audio?.codec ?? null,
    container: metadata.container,
    bitRate: rate(metadata.bitRate),
    aspectRatio: metadata.aspectRatio,
    audioSampleRate: audio?.sampleRate ?? null,
    audioChannels: audio?.channels ?? null,
    audioBitRate: rate(audio?.bitRate ?? null),
    audioStreamCount: metadata.audioStreamCount,
  };
  try {
    await assertVideoFits(project.userId, durationMs);
  } catch (error) {
    // Too long for the plan, or no upload minutes left: the video is not kept as ready.
    if (error instanceof AppError && error.code === "plan_limit") {
      await fail(project, "plan_limit", error.message);
      return;
    }
    throw error;
  }
  const becameReady = await getDb().$transaction(async (tx) => {
    const { count } = await tx.project.updateMany({
      where: { id, status: "PROCESSING", attempt },
      data: { status: "READY", errorCode: null, errorMessage: null },
    });
    if (count === 0) return false;
    await tx.videoMetadata.upsert({
      where: { sourceVideoId },
      create: { sourceVideoId, ...values },
      update: values,
    });
    await tx.sourceVideo.update({
      where: { id: sourceVideoId },
      data: { thumbnailKey, previewKeys },
    });
    await tx.usageRecord.createMany(usage(project, "VIDEO_MS", durationMs, "video"));
    return true;
  });
  if (becameReady) await autoAnalyze(project.userId, id);
}

/**
 * Brings a project up to date with its jobs. Called when a project is viewed and by the
 * maintenance run. Safe to call repeatedly and concurrently: job ids are deterministic
 * and updates are conditional on the current state.
 */
export async function syncProject(project: AnyProject): Promise<JobPhase | null> {
  const { id, userId, status, sourcePath } = project;
  if (project.deletedAt) return null;
  const folder = projectFolder(userId, id);

  if (status === "IMPORTING") {
    const jobId = jobIds(project).import;
    const phase = await step(
      project,
      "IMPORT",
      jobId,
      async () =>
        getMediaQueue().add(
          JOB_NAMES.import,
          importJobPayloadSchema.parse({
            provider: project.provider,
            url: project.sourceUrl,
            keyPrefix: folder,
            maxBytes: maxUploadBytes(),
          }),
          { jobId, priority: await jobPriority(project.userId), ...IMPORT_RETRY },
        ),
      (result) => acceptImport(project, result),
    );
    if (phase) return phase;
    // Start processing now rather than waiting for the next look.
    const next = await getDb().project.findFirst({
      where: { id, userId, status: "PROCESSING" },
      include: projectInclude,
    });
    return next ? syncProject(toProjectView(next)) : null;
  }

  if (status === "PROCESSING" && sourcePath) {
    const jobId = jobIds(project).process;
    return step(
      project,
      "PROCESS",
      jobId,
      async () =>
        getMediaQueue().add(
          JOB_NAMES.process,
          processJobPayloadSchema.parse({
            sourceKey: sourcePath,
            derivedPrefix: `${folder}/derived`,
          }),
          { jobId, priority: await jobPriority(project.userId) },
        ),
      (result) => acceptProcessing(project, result),
    );
  }
  return null;
}

/** Syncs without failing the caller when the queue or storage is unreachable. */
export async function trySync(project: AnyProject): Promise<JobPhase | null> {
  try {
    return await syncProject(project);
  } catch (error) {
    console.error(`[projects] Status check failed for ${project.id}:`, error);
    return "unknown";
  }
}

export interface ProjectFilter extends PageInput {
  status?: ProjectStatus | ProjectStatus[];
  /** List recently deleted projects instead of live ones. */
  deleted?: boolean;
}

export async function listProjects(userId: string, filter: ProjectFilter = {}) {
  const { status, deleted = false, ...page } = filter;
  const { limit, args } = pageArgs(page);
  const find = async () => {
    const rows = await getDb().project.findMany({
      where: {
        userId,
        status: Array.isArray(status) ? { in: status } : status,
        deletedAt: deleted ? { not: null } : null,
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      include: summaryInclude,
      ...args,
    });
    return toPage(rows.map(toProjectSummary), limit);
  };

  const result = await find();
  const pending = result.items.filter(
    (p) => !deleted && (p.status === "IMPORTING" || p.status === "PROCESSING"),
  );
  if (pending.length === 0) return result;
  await Promise.all(pending.map(trySync));
  return find();
}

export async function retryProcessing(userId: string, id: string) {
  const project = await getProject(userId, id);
  // Resume from the last step that left something to work with.
  const status = project.sourcePath ? "PROCESSING" : project.sourceUrl ? "IMPORTING" : null;
  if (!status) {
    throw new AppError("conflict", "There is nothing to retry. Upload the video again.", 409);
  }
  const { count } = await getDb().project.updateMany({
    where: { id, userId, status: "FAILED", deletedAt: null },
    data: { status, errorCode: null, errorMessage: null, attempt: { increment: 1 } },
  });
  if (count === 0) throw new AppError("conflict", "Only a failed project can be retried.", 409);
  await trySync(await getProject(userId, id));
}

/** Soft delete: the project disappears but its files and clips are kept until purged. */
export async function deleteProject(userId: string, id: string) {
  await getProject(userId, id);
  await getDb().project.updateMany({
    where: { id, userId, deletedAt: null },
    data: { deletedAt: new Date() },
  });
}

export async function restoreProject(userId: string, id: string) {
  if (!z.uuid().safeParse(id).success) throw notFound();
  const { count } = await getDb().project.updateMany({
    where: { id, userId, deletedAt: { not: null } },
    data: { deletedAt: null },
  });
  if (count === 0) throw notFound();
}

/** Waiting jobs are dropped. A running one would write files after they were removed. */
async function stopJobs(project: { id: string; attempt: number }) {
  const analyses = await getDb().videoAnalysis.findMany({
    where: { sourceVideo: { projectId: project.id }, status: { in: ["PENDING", "RUNNING"] } },
    select: { id: true },
  });
  for (const jobId of [
    ...Object.values(jobIds(project)),
    ...analyses.map((a) => analysisJobId(a.id)),
  ]) {
    const job = await getMediaQueue().getJob(jobId);
    if (!job) continue;
    if ((await job.getState()) === "active") {
      throw new AppError(
        "conflict",
        "This video is being processed right now. Try again in a few minutes.",
        409,
      );
    }
    await job.remove();
  }
}

/** Permanently removes files and records. Only for deleted or never-uploaded projects. */
export async function purgeProject(userId: string, id: string) {
  if (!z.uuid().safeParse(id).success) throw notFound();
  const project = await getDb().project.findFirst({
    where: { id, userId },
    include: { sourceVideo: true },
  });
  if (!project) throw notFound();
  if (!project.deletedAt && project.status !== "UPLOADING") {
    throw new AppError("conflict", "Delete the project before removing it permanently.", 409);
  }
  await stopJobs(project);
  const source = project.sourceVideo;
  if (source?.uploadId && source.storageKey) {
    await abortMultipartUpload(source.storageKey, source.uploadId);
  }
  // Files first: if removal fails the record remains and the purge can be retried.
  await deleteFolder(projectFolder(userId, id));
  // Thumbnails made before images moved into the project folder.
  if (source?.thumbnailKey) await deleteObject(source.thumbnailKey);
  await getDb().project.deleteMany({ where: { id, userId } });
}

/** An unfinished upload has nothing worth keeping; anything else can be restored. */
export async function discardProject(userId: string, id: string) {
  const project = await getProject(userId, id);
  if (project.status === "UPLOADING") await purgeProject(userId, id);
  else await deleteProject(userId, id);
}

export async function setExportResolution(
  userId: string,
  id: string,
  exportResolution: ExportResolution,
) {
  const { compositionId } = await getProject(userId, id);
  await getDb().clipComposition.updateMany({
    where: { id: compositionId, project: { id, userId } },
    data: { exportResolution },
  });
}

export async function getUsage(userId: string) {
  const db = getDb();
  const live = { userId, deletedAt: null };
  const [projects, ready, clips, stored, processed] = await Promise.all([
    db.project.count({ where: { ...live, status: { not: "UPLOADING" } } }),
    db.project.count({ where: { ...live, status: "READY" } }),
    db.clipSelection.count({ where: { composition: { deletedAt: null, project: live } } }),
    // Recently deleted projects still occupy storage until purged.
    db.sourceVideo.aggregate({
      where: { verifiedAt: { not: null }, project: { userId } },
      _sum: { sizeBytes: true },
    }),
    // The ledger counts all video ever processed, including since-removed projects.
    db.usageRecord.aggregate({ where: { userId, kind: "VIDEO_MS" }, _sum: { quantity: true } }),
  ]);
  return {
    projects,
    ready,
    clips,
    storageBytes: Number(stored._sum.sizeBytes ?? 0),
    videoMs: Number(processed._sum.quantity ?? 0),
  };
}

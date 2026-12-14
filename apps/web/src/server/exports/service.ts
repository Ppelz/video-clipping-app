/**
 * Exporting a composition: validating the request, queueing the job, following it and checking
 * what it produced. An export is SUCCEEDED only after the processor's own checks passed and this
 * side has confirmed that both stored files exist and have the reported size. Every function that
 * takes a user id scopes its queries by it, so one person can never reach another's exports.
 */
import "server-only";
import { createHash } from "node:crypto";
import {
  JOB_NAMES,
  MAX_EXPORT_CLIPS,
  MAX_EXPORT_MS,
  MAX_RENDER_MS,
  MIN_4K_SHORT_EDGE,
  MIN_RENDER_MS,
  canonicalJson,
  exportFileName,
  exportFormat,
  exportJobPayloadSchema,
  exportProgressSchema,
  exportRequestSchema,
  exportResultSchema,
  exportSettingsSchema,
  parseExportFailure,
  renderFormatSchema,
  renderLogSchema,
  resolutionHeight,
  type ExportErrorCode,
  type ExportSettings,
  type RenderFormat,
  type RenderLogEntry,
} from "@clipping/shared";
import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import { hasTranscript, transcriptForRange } from "../clips/format";
import { assertCanExport, getEntitlements, jobPriority } from "../billing/entitlements";
import { withUserLock } from "../billing/lock";
import { recordUsage } from "../billing/usage";
import { getDb } from "../db";
import { getEnv } from "../env";
import { AppError, notFound } from "../errors";
import { pageArgs, toPage, type PageInput } from "../pagination";
import { recordJob } from "../projects/jobs";
import { getMediaQueue } from "../queue";
import { deleteFolder, deleteObject, objectSize, projectFolder } from "../storage";

export const exportJobId = (exportId: string, attempt: number) => `export-${exportId}-${attempt}`;

/** Transient trouble (storage, a killed process) is retried; bad input is not. */
const EXPORT_RETRY = { attempts: 3, backoff: { type: "exponential", delay: 5000 } };
const ACTIVE = ["PENDING", "RUNNING"] as const;
/** The same slack the processor allows for a rounded end time. */
const END_SLACK_MS = 500;
const DAY_MS = 24 * 3_600_000;

const exportInclude = {
  composition: { include: { project: { include: { sourceVideo: true } } } },
} satisfies Prisma.ExportInclude;
type ExportRow = Prisma.ExportGetPayload<{ include: typeof exportInclude }>;

const isActive = (status: string) => ACTIVE.some((s) => s === status);
const outputPrefix = (row: ExportRow) =>
  `${projectFolder(row.composition.project.userId, row.composition.project.id)}/exports/${row.id}`;
const base = (projectId: string, exportId: string) =>
  `/api/projects/${projectId}/exports/${exportId}`;

const snapshotSchema = z.array(
  z.object({
    id: z.string(),
    title: z.string(),
    startMs: z.number(),
    endMs: z.number(),
    format: renderFormatSchema,
  }),
);

async function ownedProject(userId: string, projectId: string) {
  if (!z.uuid().safeParse(projectId).success) throw notFound();
  const project = await getDb().project.findFirst({
    where: { id: projectId, userId, deletedAt: null },
    include: { sourceVideo: { include: { metadata: true } } },
  });
  if (!project?.sourceVideo) throw notFound();
  return { ...project, sourceVideo: project.sourceVideo };
}

async function ownedExport(userId: string, projectId: string, exportId: string) {
  if (!z.uuid().safeParse(exportId).success) throw notFound();
  const project = await ownedProject(userId, projectId);
  const row = await getDb().export.findFirst({
    where: { id: exportId, composition: { projectId: project.id } },
    include: exportInclude,
  });
  if (!row) throw notFound();
  return row;
}

// --- what can be asked for -----------------------------------------------------------------

/** What the export page needs to know to offer only choices that will work. */
export async function getExportOptions(userId: string, projectId: string) {
  const project = await ownedProject(userId, projectId);
  const metadata = project.sourceVideo.metadata;
  const shortEdge = metadata ? Math.min(metadata.width ?? 0, metadata.height ?? 0) : 0;
  const allow4k = getEnv().EXPORT_ALLOW_4K === "true";
  const { plan, limits } = await getEntitlements(userId);
  const cap = resolutionHeight(limits.maxExportResolution) ?? 0;
  const byPlan = (resolution: "720p" | "1080p" | "2160p") =>
    (resolutionHeight(resolution) ?? 0) > cap
      ? `Your ${plan.name} plan goes up to ${limits.maxExportResolution}. Upgrade for more.`
      : null;
  const fourKReason =
    byPlan("2160p") ??
    (!allow4k
      ? "4K export is not enabled on this server."
      : shortEdge < MIN_4K_SHORT_EDGE
        ? `This video is ${metadata?.width ?? "?"}×${metadata?.height ?? "?"}, so it has no 4K detail to keep.`
        : null);
  const choice = (reason: string | null) => ({ available: reason === null, reason });
  return {
    ready: project.status === "READY",
    transcript: await hasTranscript(project.sourceVideo.id),
    retentionDays: getEnv().EXPORT_RETENTION_DAYS,
    plan: { name: plan.name, maxClipsPerExport: limits.maxClipsPerExport },
    resolutions: {
      "720p": choice(byPlan("720p")),
      "1080p": choice(byPlan("1080p")),
      "2160p": choice(fourKReason),
    },
  };
}

// --- creating -------------------------------------------------------------------------------

interface Wanted {
  id: string;
  title: string;
  startMs: number;
  endMs: number;
  format: RenderFormat;
}

const requestHash = (clips: Wanted[], settings: ExportSettings) =>
  createHash("sha256")
    .update(
      canonicalJson({
        clips: clips.map((c) => ({ start: c.startMs, end: c.endMs, format: c.format })),
        resolution: settings.resolution,
        normalizeAudio: settings.normalizeAudio,
      }),
    )
    .digest("hex")
    .slice(0, 32);

/**
 * Validates the request against the composition and the video, then queues the export. Asking
 * again for the same clips and settings shares the existing export instead of rendering twice.
 */
export async function createExports(userId: string, projectId: string, input: unknown) {
  const parsed = exportRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError(
      "invalid_request",
      parsed.error.issues[0]?.message ?? "Invalid request.",
      400,
    );
  }
  const { clipIds, ...settings } = parsed.data;
  const project = await ownedProject(userId, projectId);
  const { sourceVideo } = project;
  const metadata = sourceVideo.metadata;
  const durationMs = metadata?.durationMs;
  if (
    project.status !== "READY" ||
    !sourceVideo.storageKey ||
    !sourceVideo.verifiedAt ||
    !durationMs
  ) {
    throw new AppError("conflict", "The video is not ready to be exported yet.", 409);
  }

  const composition = await getDb().clipComposition.findFirst({
    where: { projectId: project.id, deletedAt: null },
    orderBy: { createdAt: "asc" },
    include: { selections: { orderBy: { position: "asc" } } },
  });
  if (!composition) throw new AppError("conflict", "There are no clips to export yet.", 409);

  let chosen = composition.selections;
  if (clipIds) {
    const known = new Set(composition.selections.map((s) => s.id));
    if (new Set(clipIds).size !== clipIds.length || clipIds.some((id) => !known.has(id))) {
      throw new AppError("not_found", "One of the chosen clips was not found.", 404);
    }
    const wanted = new Set(clipIds);
    chosen = composition.selections.filter((s) => wanted.has(s.id));
  } else {
    chosen = chosen.filter((s) => s.selected);
  }
  if (chosen.length === 0) {
    throw new AppError(
      "conflict",
      "No clips are chosen for export. Tick at least one clip in the editor.",
      409,
    );
  }
  if (chosen.length > MAX_EXPORT_CLIPS) {
    throw new AppError("invalid_request", `Export at most ${MAX_EXPORT_CLIPS} clips at once.`, 400);
  }

  const wanted: Wanted[] = chosen.map((clip) => ({
    id: clip.id,
    title: clip.title,
    startMs: clip.startMs,
    endMs: Math.min(clip.endMs, durationMs),
    format: exportFormat(clip, settings),
  }));
  for (const clip of chosen) {
    const label = `"${clip.title}"`;
    if (clip.startMs < 0 || clip.startMs >= durationMs || clip.endMs > durationMs + END_SLACK_MS) {
      throw new AppError(
        "invalid_request",
        `${label} is outside the video, which is ${(durationMs / 1000).toFixed(1)} s long.`,
        400,
      );
    }
  }
  for (const clip of wanted) {
    const length = clip.endMs - clip.startMs;
    if (length < MIN_RENDER_MS || length > MAX_RENDER_MS) {
      throw new AppError(
        "invalid_request",
        `"${clip.title}" must be between ${MIN_RENDER_MS / 1000} s and ${MAX_RENDER_MS / 60_000} minutes long.`,
        400,
      );
    }
  }
  const total = wanted.reduce((sum, clip) => sum + (clip.endMs - clip.startMs), 0);
  if (settings.mode === "combined" && total > MAX_EXPORT_MS) {
    throw new AppError(
      "invalid_request",
      `A combined export can be at most ${MAX_EXPORT_MS / 60_000} minutes long; these clips add up to ${Math.round(total / 60_000)}.`,
      400,
    );
  }

  if (settings.resolution === "2160p") {
    const options = await getExportOptions(userId, projectId);
    if (!options.resolutions["2160p"].available) {
      throw new AppError(
        "conflict",
        options.resolutions["2160p"].reason ?? "4K is not available.",
        409,
      );
    }
  }
  if (wanted.some((clip) => clip.format.captions) && !(await hasTranscript(sourceVideo.id))) {
    throw new AppError(
      "conflict",
      "Captions need a transcript, and this video doesn't have one yet. Run Find clips first, or export without captions.",
      409,
    );
  }

  const groups = settings.mode === "combined" ? [wanted] : wanted.map((clip) => [clip]);
  const batchId = groups.length > 1 ? crypto.randomUUID() : null;
  const results: { id: string; reused: boolean }[] = [];
  await withUserLock(userId, async () => {
    for (const group of groups) {
      const hash = requestHash(group, settings);
      const sharedWith = {
        compositionId: composition.id,
        requestHash: hash,
        filesRemovedAt: null,
      };
      const existing = await getDb().export.findFirst({
        where: { ...sharedWith, status: { in: [...ACTIVE, "SUCCEEDED"] } },
        orderBy: { createdAt: "desc" },
        select: { id: true },
      });
      if (existing) {
        results.push({ id: existing.id, reused: true });
        continue;
      }
      const title =
        group.length === 1 ? group[0]!.title : `${project.title}, ${group.length} clips`;
      // Plan limits, counted with everything already running, under the lock.
      await assertCanExport(userId, {
        files: 1,
        clipsPerFile: group.length,
        resolution: settings.resolution,
        formats: group.map((clip) => clip.format),
      });
      try {
        const created = await getDb().export.create({
          data: {
            compositionId: composition.id,
            compositionVersion: composition.version,
            title,
            mode: settings.mode,
            batchId,
            resolution: settings.resolution,
            settings: exportSettingsSchema.parse(settings) as Prisma.InputJsonValue,
            requestHash: hash,
            clips: group.map((c) => ({
              id: c.id,
              title: c.title,
              startMs: c.startMs,
              endMs: c.endMs,
              format: c.format,
            })) as Prisma.InputJsonValue,
            segments: group.length,
          },
          select: { id: true },
        });
        results.push({ id: created.id, reused: false });
      } catch (error) {
        // Another request created the identical export first.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
          const winner = await getDb().export.findFirst({
            where: { ...sharedWith, status: { in: [...ACTIVE] } },
            select: { id: true },
          });
          if (winner) {
            results.push({ id: winner.id, reused: true });
            continue;
          }
        }
        throw error;
      }
    }
  });
  // If the queue is down the export stays pending and maintenance queues it later.
  for (const result of results) if (!result.reused) await trySyncExport(result.id);
  return { exports: results, batchId };
}

// --- following the job ----------------------------------------------------------------------

/** Removes whatever a failed or abandoned export left in storage. Best effort. */
async function removeOutputs(row: ExportRow) {
  try {
    await deleteFolder(outputPrefix(row));
  } catch (error) {
    console.error(`[exports] Could not clean up ${row.id}:`, error);
  }
}

async function failExport(
  row: ExportRow,
  code: ExportErrorCode,
  message: string,
  log: RenderLogEntry[] | null,
) {
  const updated = await getDb().export.updateMany({
    where: { id: row.id, status: { in: [...ACTIVE] } },
    data: {
      status: "FAILED",
      errorCode: code,
      errorMessage: message,
      completedAt: new Date(),
      ...(log ? { log: log as Prisma.InputJsonValue } : {}),
    },
  });
  if (updated.count > 0) await removeOutputs(row);
}

/** Marks an export ready, but only after confirming the stored files are what was reported. */
async function acceptExport(row: ExportRow, raw: unknown) {
  const result = exportResultSchema.safeParse(raw);
  const prefix = outputPrefix(row);
  if (
    !result.success ||
    result.data.videoKey !== `${prefix}/export.mp4` ||
    result.data.thumbnailKey !== `${prefix}/thumbnail.jpg`
  ) {
    console.error(`[exports] Export ${row.id} returned an unusable result`);
    return failExport(row, "output_invalid", parseExportFailure("output_invalid: x").message, null);
  }
  const { data } = result;
  const [videoSize, thumbnailSize] = await Promise.all([
    objectSize(data.videoKey),
    objectSize(data.thumbnailKey),
  ]);
  if (videoSize !== data.sizeBytes || thumbnailSize !== data.thumbnailBytes) {
    console.error(`[exports] Export ${row.id}: stored sizes ${videoSize}/${thumbnailSize} differ`);
    return failExport(
      row,
      "storage_failed",
      parseExportFailure("storage_failed: x").message,
      data.log,
    );
  }
  const now = new Date();
  const accepted = await getDb().export.updateMany({
    where: { id: row.id, status: { in: [...ACTIVE] } },
    data: {
      status: "SUCCEEDED",
      stage: null,
      progress: 100,
      storageKey: data.videoKey,
      thumbnailKey: data.thumbnailKey,
      sizeBytes: BigInt(data.sizeBytes),
      durationMs: data.durationMs,
      width: data.width,
      height: data.height,
      videoCodec: data.videoCodec,
      audioCodec: data.audioCodec,
      audioNormalized: data.audioNormalized,
      result: data.segments as Prisma.InputJsonValue,
      errorCode: null,
      errorMessage: null,
      log: data.log as Prisma.InputJsonValue,
      completedAt: now,
      expiresAt: new Date(now.getTime() + getEnv().EXPORT_RETENTION_DAYS * DAY_MS),
    },
  });
  // Counted once, when it is accepted. A retry of the same export has the same key.
  if (accepted.count > 0) {
    await recordUsage({
      userId: row.composition.project.userId,
      projectId: row.composition.project.id,
      kind: "EXPORT",
      quantity: 1,
      key: `export:${row.id}`,
    });
  }
}

async function syncExport(row: ExportRow): Promise<void> {
  const { project } = row.composition;
  const { sourceVideo } = project;
  if (!isActive(row.status)) return;
  if (project.deletedAt || !sourceVideo?.verifiedAt || !sourceVideo.storageKey) return;

  const jobId = exportJobId(row.id, row.attempt);
  const queue = getMediaQueue();
  let job = await queue.getJob(jobId);
  if (!job) {
    const settings = exportSettingsSchema.parse(row.settings);
    const clips = snapshotSchema.parse(row.clips);
    const segments = await Promise.all(
      clips.map(async (clip) => ({
        title: clip.title,
        startMs: clip.startMs,
        endMs: clip.endMs,
        format: clip.format,
        // Only captions need the words; the job is lighter without them.
        transcript: clip.format.captions
          ? await transcriptForRange(sourceVideo.id, clip.startMs, clip.endMs)
          : [],
      })),
    );
    await queue.add(
      JOB_NAMES.export,
      exportJobPayloadSchema.parse({
        sourceKey: sourceVideo.storageKey,
        outputPrefix: outputPrefix(row),
        resolution: settings.resolution,
        normalizeAudio: settings.normalizeAudio,
        segments,
      }),
      { jobId, priority: await jobPriority(project.userId), ...EXPORT_RETRY },
    );
    await recordJob(project.id, "EXPORT", jobId, "PENDING");
    return;
  }
  const state = await job.getState();
  // Read again: it may have moved on between the two calls.
  job = await queue.getJob(jobId);
  if (!job) return;
  const progress = exportProgressSchema.safeParse(job.progress);

  if (state === "completed") {
    await acceptExport(row, job.returnvalue);
    await recordJob(project.id, "EXPORT", jobId, "SUCCEEDED");
  } else if (state === "failed") {
    const { code, message } = parseExportFailure(job.failedReason ?? "");
    await failExport(row, code, message, progress.success ? progress.data.log : null);
    await recordJob(project.id, "EXPORT", jobId, "FAILED", message);
  } else {
    if (state === "active") await recordJob(project.id, "EXPORT", jobId, "RUNNING");
    await getDb().export.updateMany({
      where: { id: row.id, status: { in: [...ACTIVE] } },
      data: {
        status: state === "active" ? "RUNNING" : "PENDING",
        startedAt: state === "active" && !row.startedAt ? new Date() : undefined,
        // "delayed" means an attempt failed and another is scheduled.
        stage: state === "delayed" ? "retrying" : progress.data?.stage,
        progress: progress.data?.percent,
        segment: progress.data?.segment,
        segments: progress.data?.segments,
        ...(progress.success ? { log: progress.data.log as Prisma.InputJsonValue } : {}),
      },
    });
  }
}

export async function trySyncExport(exportId: string): Promise<boolean> {
  try {
    const row = await getDb().export.findUnique({
      where: { id: exportId },
      include: exportInclude,
    });
    if (row) await syncExport(row);
    return true;
  } catch (error) {
    console.error(`[exports] Status check failed for ${exportId}:`, error);
    return false;
  }
}

/** Maintenance: moves exports along (and queues any that never reached the queue). */
export async function advancePendingExports(): Promise<void> {
  const pending = await getDb().export.findMany({
    where: {
      status: { in: [...ACTIVE] },
      composition: { project: { deletedAt: null } },
    },
    select: { id: true },
    orderBy: { updatedAt: "asc" },
    take: 100,
  });
  for (const { id } of pending) await trySyncExport(id);
}

/** Maintenance: finished files past their retention are removed; the history entry stays. */
export async function removeExpiredExports(now = new Date()): Promise<number> {
  const expired = await getDb().export.findMany({
    where: { status: "SUCCEEDED", filesRemovedAt: null, expiresAt: { lt: now } },
    include: exportInclude,
    take: 50,
  });
  let removed = 0;
  for (const row of expired) {
    try {
      // Files first: if storage fails the record is left alone and this runs again.
      for (const key of [row.storageKey, row.thumbnailKey]) if (key) await deleteObject(key);
      await getDb().export.updateMany({
        where: { id: row.id, filesRemovedAt: null },
        data: { filesRemovedAt: now },
      });
      removed += 1;
    } catch (error) {
      console.error(`[exports] Could not remove expired export ${row.id}:`, error);
    }
  }
  return removed;
}

// --- reading --------------------------------------------------------------------------------

/** A rough time left, from how long the work so far has taken. Null when it can't be told. */
function estimateSeconds(row: ExportRow, now = Date.now()): number | null {
  if (row.status !== "RUNNING" || !row.startedAt || row.progress < 5 || row.progress >= 100) {
    return null;
  }
  const elapsed = (now - row.startedAt.getTime()) / 1000;
  if (elapsed < 2) return null;
  return Math.max(1, Math.round((elapsed * (100 - row.progress)) / row.progress));
}

function toView(row: ExportRow, projectId: string, withLog: boolean) {
  const available = row.status === "SUCCEEDED" && row.storageKey && !row.filesRemovedAt;
  const settings = exportSettingsSchema.safeParse(row.settings);
  const clips = snapshotSchema.safeParse(row.clips);
  const log = renderLogSchema.safeParse(row.log);
  return {
    id: row.id,
    title: row.title,
    mode: row.mode,
    batchId: row.batchId,
    status: row.status,
    stage: row.stage,
    progress: row.progress,
    segment: row.segment,
    segments: row.segments,
    etaSeconds: estimateSeconds(row),
    attempt: row.attempt,
    settings: settings.success ? settings.data : null,
    clips: clips.success
      ? clips.data.map((c) => ({ id: c.id, title: c.title, startMs: c.startMs, endMs: c.endMs }))
      : [],
    error: row.errorCode
      ? {
          code: row.errorCode,
          message: row.errorMessage ?? "The export could not be made.",
        }
      : null,
    durationMs: row.durationMs,
    width: row.width,
    height: row.height,
    sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
    videoCodec: row.videoCodec,
    audioCodec: row.audioCodec,
    audioNormalized: row.audioNormalized,
    downloadCount: row.downloadCount,
    lastDownloadedAt: row.lastDownloadedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    /** The file was removed after its retention period; the entry is kept as history. */
    expired: row.filesRemovedAt !== null,
    hasLog: log.success && log.data.length > 0,
    log: withLog && log.success ? log.data : [],
    // Authenticated routes. A download first checks who is asking, then redirects to a
    // storage URL that expires.
    downloadUrl: available ? `${base(projectId, row.id)}/download` : null,
    thumbnailUrl: available && row.thumbnailKey ? `${base(projectId, row.id)}/thumbnail` : null,
  };
}
export type ExportView = ReturnType<typeof toView>;

/** The project's exports, newest first, after moving any unfinished ones along. */
export async function listExports(userId: string, projectId: string, page: PageInput = {}) {
  const project = await ownedProject(userId, projectId);
  const where = { composition: { projectId: project.id } };
  const unfinished = await getDb().export.findMany({
    where: { ...where, status: { in: [...ACTIVE] } },
    select: { id: true },
  });
  let reachable = true;
  for (const { id } of unfinished) reachable = (await trySyncExport(id)) && reachable;

  const { limit, args } = pageArgs(page);
  const rows = await getDb().export.findMany({
    where,
    include: exportInclude,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...args,
  });
  const { items, nextCursor } = toPage(rows, limit);
  return {
    queueReachable: reachable,
    exports: items.map((row) => toView(row, projectId, false)),
    nextCursor,
  };
}

export async function getExport(userId: string, projectId: string, exportId: string) {
  const row = await ownedExport(userId, projectId, exportId);
  if (isActive(row.status)) await trySyncExport(row.id);
  return toView(await ownedExport(userId, projectId, exportId), projectId, true);
}

/**
 * The stored file to send, only once it has passed every check and while it is kept. The caller
 * turns it into a short-lived signed URL.
 */
export async function getExportFile(
  userId: string,
  projectId: string,
  exportId: string,
  kind: "video" | "thumbnail",
) {
  const row = await ownedExport(userId, projectId, exportId);
  const key = kind === "video" ? row.storageKey : row.thumbnailKey;
  if (row.status !== "SUCCEEDED" || !key) {
    throw new AppError("not_found", "This export is not ready.", 404);
  }
  if (row.filesRemovedAt) {
    throw new AppError(
      "not_found",
      "This export's file was removed after its retention period. Export again to get a new one.",
      404,
    );
  }
  if (kind === "video") {
    await getDb().export.updateMany({
      where: { id: row.id },
      data: { downloadCount: { increment: 1 }, lastDownloadedAt: new Date() },
    });
  }
  return {
    key,
    downloadName: exportFileName(row.title),
    expiresInSeconds: getEnv().EXPORT_DOWNLOAD_URL_SECONDS,
  };
}

// --- changing -------------------------------------------------------------------------------

/** Runs a failed export again with the same settings. */
export async function retryExport(userId: string, projectId: string, exportId: string) {
  const row = await ownedExport(userId, projectId, exportId);
  if (row.status !== "FAILED") {
    throw new AppError("conflict", "Only a failed export can be retried.", 409);
  }
  try {
    const updated = await getDb().export.updateMany({
      where: { id: row.id, status: "FAILED" },
      data: {
        status: "PENDING",
        attempt: { increment: 1 },
        stage: null,
        progress: 0,
        segment: null,
        errorCode: null,
        errorMessage: null,
        log: Prisma.DbNull,
        startedAt: null,
        completedAt: null,
      },
    });
    if (updated.count === 0) {
      throw new AppError("conflict", "This export was already retried.", 409);
    }
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new AppError("conflict", "The same export is already being made.", 409);
    }
    throw error;
  }
  await trySyncExport(row.id);
}

/** Removes an export and its files. One that is still rendering has to finish first. */
export async function deleteExport(userId: string, projectId: string, exportId: string) {
  const row = await ownedExport(userId, projectId, exportId);
  if (isActive(row.status)) {
    throw new AppError("conflict", "This export is still rendering. Wait for it to finish.", 409);
  }
  // Files first: if storage fails the row stays and the delete can be tried again.
  for (const key of [row.storageKey, row.thumbnailKey]) if (key) await deleteObject(key);
  await getDb().export.deleteMany({ where: { id: row.id } });
}

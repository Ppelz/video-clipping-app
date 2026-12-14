/**
 * Rendering clips: queueing the job, following it and checking what it produced.
 * A clip is READY only after the processor's own checks passed and this side has confirmed
 * that both stored files exist and have the reported size. Every function that takes a user
 * id scopes its queries by it.
 */
import "server-only";
import {
  JOB_NAMES,
  MAX_RENDER_MS,
  MIN_RENDER_MS,
  PLAIN_FORMAT,
  PREVIEW_MS,
  parseRenderFailure,
  renderFormatSchema,
  renderJobPayloadSchema,
  renderLogSchema,
  renderProgressSchema,
  renderRequestSchema,
  renderResultSchema,
  requestFormat,
  selectionFormat,
  type RenderErrorCode,
  type RenderFormat,
  type RenderLogEntry,
} from "@clipping/shared";
import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import { assertCanRender, jobPriority } from "../billing/entitlements";
import { withUserLock } from "../billing/lock";
import { recordUsage } from "../billing/usage";
import { getDb } from "../db";
import { AppError, notFound } from "../errors";
import { recordJob } from "../projects/jobs";
import { getMediaQueue } from "../queue";
import { deleteObject, objectSize, projectFolder } from "../storage";
import { formatHash, hasTranscript, transcriptForRange } from "./format";
import { fitToPreset } from "./presets";

export const renderJobId = (renderId: string, attempt: number) => `render-${renderId}-${attempt}`;

/** Transient trouble (storage, a killed process) is retried; bad input is not. */
const RENDER_RETRY = { attempts: 3, backoff: { type: "exponential", delay: 5000 } };
const ACTIVE = ["PENDING", "RUNNING"] as const;
/** The same slack the processor allows for a rounded end time. */
const END_SLACK_MS = 500;

const renderInclude = {
  sourceVideo: { include: { project: true } },
} satisfies Prisma.ClipRenderInclude;
type Render = Prisma.ClipRenderGetPayload<{ include: typeof renderInclude }>;

const isActive = (status: string) => ACTIVE.some((s) => s === status);
const outputPrefix = (render: Render) =>
  `${projectFolder(render.sourceVideo.project.userId, render.sourceVideo.project.id)}/clips/${render.id}`;

async function ownedProject(userId: string, projectId: string) {
  if (!z.uuid().safeParse(projectId).success) throw notFound();
  const project = await getDb().project.findFirst({
    where: { id: projectId, userId, deletedAt: null },
    include: { sourceVideo: { include: { metadata: true } } },
  });
  if (!project?.sourceVideo) throw notFound();
  return { ...project, sourceVideo: project.sourceVideo };
}

async function ownedRender(userId: string, projectId: string, renderId: string) {
  if (!z.uuid().safeParse(renderId).success) throw notFound();
  const project = await ownedProject(userId, projectId);
  const render = await getDb().clipRender.findFirst({
    where: { id: renderId, sourceVideoId: project.sourceVideo.id },
    include: renderInclude,
  });
  if (!render) throw notFound();
  return render;
}

interface Wanted {
  title: string;
  startMs: number;
  endMs: number;
  suggestedClipId: string | null;
  clipSelectionId: string | null;
  format: RenderFormat;
}

/** A preview is only this long and this small: it is for checking the look, not for keeping. */
const PREVIEW_RESOLUTION = "480p";
const PREVIEW_MAX_AGE_MS = 30 * 60_000;

/** Asks for the chosen clips to be cut. Identical requests reuse the existing result. */
export async function createRenders(userId: string, projectId: string, input: unknown) {
  const parsed = renderRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError(
      "invalid_request",
      parsed.error.issues[0]?.message ?? "Invalid request.",
      400,
    );
  }
  const request = parsed.data;
  const project = await ownedProject(userId, projectId);
  const { sourceVideo } = project;
  const durationMs = sourceVideo.metadata?.durationMs;
  if (project.status !== "READY" || !sourceVideo.storageKey || !durationMs) {
    throw new AppError("conflict", "The video is not ready to be cut yet.", 409);
  }

  const wanted: Wanted[] = [];
  if (request.suggestionIds.length > 0) {
    const found = await getDb().suggestedClip.findMany({
      where: { id: { in: request.suggestionIds }, sourceVideoId: sourceVideo.id },
    });
    if (found.length !== new Set(request.suggestionIds).size) throw notFound();
    for (const clip of found) {
      wanted.push({
        title: clip.title,
        startMs: clip.startMs,
        endMs: clip.endMs,
        suggestedClipId: clip.id,
        clipSelectionId: null,
        format: requestFormat(request),
      });
    }
  }
  if (request.selectionIds.length > 0) {
    const found = await getDb().clipSelection.findMany({
      where: {
        id: { in: request.selectionIds },
        composition: { projectId: project.id, deletedAt: null },
      },
    });
    if (found.length !== new Set(request.selectionIds).size) throw notFound();
    for (const clip of found) {
      wanted.push({
        title: clip.title,
        startMs: clip.startMs,
        endMs: clip.endMs,
        suggestedClipId: clip.suggestedClipId,
        clipSelectionId: clip.id,
        // A clip from the editor is rendered with the settings saved on it.
        format: selectionFormat(clip),
      });
    }
  }

  if (request.preview && wanted.length !== 1) {
    throw new AppError("invalid_request", "A preview is made for one clip at a time.", 400);
  }
  if (wanted.some((clip) => clip.format.captions) && !(await hasTranscript(sourceVideo.id))) {
    throw new AppError(
      "conflict",
      "Captions need a transcript, and this video doesn't have one yet. Run Find clips first, or turn captions off.",
      409,
    );
  }

  const sentences = request.preset === undefined ? [] : await transcriptSentences(sourceVideo.id);
  const plans = wanted.map((clip) => {
    const fit = request.preview
      ? { ...clip, note: null }
      : fitToPreset(clip, request.preset, sentences);
    // The source's own duration is the limit, with a little room for rounding.
    let { startMs } = fit;
    let endMs = Math.min(fit.endMs, durationMs);
    const label = `"${clip.title}"`;
    if (fit.startMs < 0 || fit.startMs >= durationMs || fit.endMs > durationMs + END_SLACK_MS) {
      throw new AppError(
        "invalid_request",
        `${label} is outside the video, which is ${(durationMs / 1000).toFixed(1)} s long.`,
        400,
      );
    }
    if (request.preview) {
      // A short sample inside the clip, from where the person is looking.
      const wantedStart = request.previewFromMs ?? startMs;
      startMs = Math.min(Math.max(wantedStart, startMs), Math.max(startMs, endMs - PREVIEW_MS));
      endMs = Math.min(endMs, startMs + PREVIEW_MS);
    }
    if (endMs - startMs < MIN_RENDER_MS || endMs - startMs > MAX_RENDER_MS) {
      throw new AppError(
        "invalid_request",
        `${label} must be between ${MIN_RENDER_MS / 1000} s and ${MAX_RENDER_MS / 60_000} minutes long.`,
        400,
      );
    }
    return { ...clip, startMs, endMs, fitNote: fit.note };
  });

  const results: { id: string; reused: boolean; fitNote: string | null }[] = [];
  const resolution = request.preview ? PREVIEW_RESOLUTION : request.resolution;
  const normalizeAudio = request.preview ? false : request.normalizeAudio;
  if (request.preview) await removeStalePreviews(sourceVideo.id);
  await withUserLock(userId, async () => {
    for (const plan of plans) {
      const same = {
        sourceVideoId: sourceVideo.id,
        startMs: plan.startMs,
        endMs: plan.endMs,
        resolution,
        normalizeAudio,
        formatHash: formatHash(plan.format),
        preview: request.preview,
      };
      const existing = await getDb().clipRender.findFirst({
        where: { ...same, status: { in: [...ACTIVE, "SUCCEEDED"] } },
        orderBy: { createdAt: "desc" },
        select: { id: true },
      });
      if (existing) {
        results.push({ id: existing.id, reused: true, fitNote: plan.fitNote });
        continue;
      }
      // Plan limits, counted with everything already running, under the lock.
      await assertCanRender(userId, {
        count: 1,
        resolution,
        sourceShortEdge:
          sourceVideo.metadata?.width && sourceVideo.metadata.height
            ? Math.min(sourceVideo.metadata.width, sourceVideo.metadata.height)
            : null,
        preview: request.preview,
        formats: [plan.format],
      });
      try {
        const created = await getDb().clipRender.create({
          data: {
            ...same,
            suggestedClipId: plan.suggestedClipId,
            clipSelectionId: plan.clipSelectionId,
            title: plan.title,
            preset: request.preview ? undefined : request.preset,
            fitNote: plan.fitNote,
            format: renderFormatSchema.parse(plan.format) as Prisma.InputJsonValue,
          },
          select: { id: true },
        });
        results.push({ id: created.id, reused: false, fitNote: plan.fitNote });
      } catch (error) {
        // Another request created the identical render first.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
          const winner = await getDb().clipRender.findFirst({
            where: { ...same, status: { in: [...ACTIVE] } },
            select: { id: true },
          });
          if (winner) {
            results.push({ id: winner.id, reused: true, fitNote: plan.fitNote });
            continue;
          }
        }
        throw error;
      }
    }
  });
  // If the queue is down the render stays pending and maintenance queues it later.
  for (const result of results) if (!result.reused) await trySyncRender(result.id);
  return { renders: results };
}

/** Deletes a render's files and its row. */
async function removeRender(render: {
  id: string;
  storageKey: string | null;
  thumbnailKey: string | null;
}) {
  // Files first: if storage fails the row stays and the delete can be tried again.
  for (const key of [render.storageKey, render.thumbnailKey]) if (key) await deleteObject(key);
  await getDb().clipRender.deleteMany({ where: { id: render.id } });
}

/** Finished previews are not kept: a new one replaces the old ones, and they expire. */
async function removeStalePreviews(sourceVideoId: string, olderThanMs = 0) {
  const stale = await getDb().clipRender.findMany({
    where: {
      sourceVideoId,
      preview: true,
      status: { notIn: [...ACTIVE] },
      createdAt: { lt: new Date(Date.now() - olderThanMs) },
    },
    select: { id: true, storageKey: true, thumbnailKey: true },
  });
  for (const render of stale) {
    try {
      await removeRender(render);
    } catch (error) {
      console.error(`[clips] Could not remove preview ${render.id}:`, error);
    }
  }
}

/** Maintenance: previews that nobody is looking at any more. */
export async function removeExpiredPreviews(): Promise<void> {
  const sources = await getDb().clipRender.findMany({
    where: {
      preview: true,
      status: { notIn: [...ACTIVE] },
      createdAt: { lt: new Date(Date.now() - PREVIEW_MAX_AGE_MS) },
    },
    select: { sourceVideoId: true },
    distinct: ["sourceVideoId"],
    take: 100,
  });
  for (const { sourceVideoId } of sources)
    await removeStalePreviews(sourceVideoId, PREVIEW_MAX_AGE_MS);
}

async function transcriptSentences(sourceVideoId: string) {
  const transcription = await getDb().transcription.findFirst({
    where: { sourceVideoId, status: "SUCCEEDED" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true },
  });
  if (!transcription) return [];
  return getDb().transcriptSegment.findMany({
    where: { transcriptionId: transcription.id },
    orderBy: { position: "asc" },
    select: { startMs: true, endMs: true },
  });
}

async function failRender(
  render: Render,
  code: RenderErrorCode,
  message: string,
  log: RenderLogEntry[] | null,
) {
  await getDb().clipRender.updateMany({
    where: { id: render.id, status: { in: [...ACTIVE] } },
    data: {
      status: "FAILED",
      errorCode: code,
      errorMessage: message,
      completedAt: new Date(),
      ...(log ? { log: log as Prisma.InputJsonValue } : {}),
    },
  });
}

/** Marks a render ready, but only after confirming the stored files are what was reported. */
async function acceptRender(render: Render, raw: unknown) {
  const result = renderResultSchema.safeParse(raw);
  const prefix = outputPrefix(render);
  if (
    !result.success ||
    result.data.videoKey !== `${prefix}/clip.mp4` ||
    result.data.thumbnailKey !== `${prefix}/thumbnail.jpg`
  ) {
    console.error(`[clips] Render ${render.id} returned an unusable result`);
    return failRender(
      render,
      "output_invalid",
      parseRenderFailure("output_invalid: x").message,
      null,
    );
  }
  const { data } = result;
  const [videoSize, thumbnailSize] = await Promise.all([
    objectSize(data.videoKey),
    objectSize(data.thumbnailKey),
  ]);
  if (videoSize !== data.sizeBytes || thumbnailSize !== data.thumbnailBytes) {
    console.error(`[clips] Render ${render.id}: stored sizes ${videoSize}/${thumbnailSize} differ`);
    return failRender(
      render,
      "storage_failed",
      parseRenderFailure("storage_failed: x").message,
      data.log,
    );
  }
  const accepted = await getDb().clipRender.updateMany({
    where: { id: render.id, status: { in: [...ACTIVE] } },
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
      captionCues: data.captionCues,
      framingUsed: data.framing,
      // The range actually cut (its end may have been brought back to the video's end).
      startMs: data.startMs,
      endMs: data.endMs,
      errorCode: null,
      errorMessage: null,
      log: data.log as Prisma.InputJsonValue,
      completedAt: new Date(),
    },
  });
  // Counted once, when it is accepted: a retried job has the same key and adds nothing.
  if (accepted.count > 0 && !render.preview) {
    await recordUsage({
      userId: render.sourceVideo.project.userId,
      projectId: render.sourceVideo.project.id,
      kind: "RENDER",
      quantity: 1,
      key: `render:${render.id}`,
    });
  }
}

async function syncRender(render: Render): Promise<void> {
  const { sourceVideo } = render;
  const { project } = sourceVideo;
  if (!isActive(render.status)) return;
  if (project.deletedAt || !sourceVideo.verifiedAt || !sourceVideo.storageKey) return;

  const jobId = renderJobId(render.id, render.attempt);
  const queue = getMediaQueue();
  let job = await queue.getJob(jobId);
  if (!job) {
    const format = renderFormatSchema.parse(render.format ?? PLAIN_FORMAT);
    await queue.add(
      JOB_NAMES.render,
      renderJobPayloadSchema.parse({
        sourceKey: sourceVideo.storageKey,
        outputPrefix: outputPrefix(render),
        startMs: render.startMs,
        endMs: render.endMs,
        resolution: render.resolution,
        normalizeAudio: render.normalizeAudio,
        format,
        // Only captions need the words; the job is lighter without them.
        transcript: format.captions
          ? await transcriptForRange(sourceVideo.id, render.startMs, render.endMs)
          : [],
      }),
      { jobId, priority: await jobPriority(project.userId), ...RENDER_RETRY },
    );
    await recordJob(project.id, "RENDER", jobId, "PENDING");
    return;
  }
  const state = await job.getState();
  // Read again: it may have moved on between the two calls.
  job = await queue.getJob(jobId);
  if (!job) return;
  const progress = renderProgressSchema.safeParse(job.progress);

  if (state === "completed") {
    await acceptRender(render, job.returnvalue);
    await recordJob(project.id, "RENDER", jobId, "SUCCEEDED");
  } else if (state === "failed") {
    const { code, message } = parseRenderFailure(job.failedReason ?? "");
    await failRender(render, code, message, progress.success ? progress.data.log : null);
    await recordJob(project.id, "RENDER", jobId, "FAILED", message);
  } else {
    if (state === "active") await recordJob(project.id, "RENDER", jobId, "RUNNING");
    await getDb().clipRender.updateMany({
      where: { id: render.id, status: { in: [...ACTIVE] } },
      data: {
        status: state === "active" ? "RUNNING" : "PENDING",
        // "delayed" means an attempt failed and another is scheduled.
        stage: state === "delayed" ? "retrying" : progress.data?.stage,
        progress: progress.data?.percent,
        ...(progress.success ? { log: progress.data.log as Prisma.InputJsonValue } : {}),
      },
    });
  }
}

export async function trySyncRender(renderId: string): Promise<boolean> {
  try {
    const render = await getDb().clipRender.findUnique({
      where: { id: renderId },
      include: renderInclude,
    });
    if (render) await syncRender(render);
    return true;
  } catch (error) {
    console.error(`[clips] Status check failed for ${renderId}:`, error);
    return false;
  }
}

export async function advancePendingRenders(): Promise<void> {
  const pending = await getDb().clipRender.findMany({
    where: { status: { in: [...ACTIVE] }, sourceVideo: { project: { deletedAt: null } } },
    select: { id: true },
    orderBy: { updatedAt: "asc" },
    take: 100,
  });
  for (const { id } of pending) await trySyncRender(id);
}

const base = (projectId: string, renderId: string) =>
  `/api/projects/${projectId}/renders/${renderId}`;

function describeFormat(raw: unknown) {
  const format = renderFormatSchema.safeParse(raw);
  const value = format.success ? format.data : PLAIN_FORMAT;
  return {
    aspect: value.aspect,
    reframe: value.aspect === "original" ? null : value.reframe,
    captionPreset: value.captions?.preset ?? null,
    captionMode: value.captions?.mode ?? null,
  };
}

function toView(render: Render, projectId: string) {
  const ready = render.status === "SUCCEEDED" && render.storageKey;
  const log = renderLogSchema.safeParse(render.log);
  return {
    format: describeFormat(render.format),
    preview: render.preview,
    captionCues: render.captionCues,
    framingUsed: render.framingUsed,
    id: render.id,
    title: render.title,
    startMs: render.startMs,
    endMs: render.endMs,
    resolution: render.resolution,
    normalizeAudio: render.normalizeAudio,
    preset: render.preset,
    fitNote: render.fitNote,
    status: render.status,
    stage: render.stage,
    progress: render.progress,
    error: render.errorCode
      ? {
          code: render.errorCode,
          message: render.errorMessage ?? "The clip could not be rendered.",
        }
      : null,
    durationMs: render.durationMs,
    width: render.width,
    height: render.height,
    sizeBytes: render.sizeBytes === null ? null : Number(render.sizeBytes),
    videoCodec: render.videoCodec,
    audioCodec: render.audioCodec,
    audioNormalized: render.audioNormalized,
    suggestionId: render.suggestedClipId,
    selectionId: render.clipSelectionId,
    createdAt: render.createdAt.toISOString(),
    completedAt: render.completedAt?.toISOString() ?? null,
    log: log.success ? log.data : [],
    // Authenticated routes that redirect to short-lived storage URLs.
    playbackUrl: ready ? `${base(projectId, render.id)}/video` : null,
    downloadUrl: ready ? `${base(projectId, render.id)}/video?download` : null,
    thumbnailUrl: ready ? `${base(projectId, render.id)}/thumbnail` : null,
  };
}
export type RenderView = ReturnType<typeof toView>;

/** Every render of the project, newest first, after moving any unfinished ones along. */
export async function listRenders(userId: string, projectId: string) {
  const project = await ownedProject(userId, projectId);
  const where = { sourceVideoId: project.sourceVideo.id, preview: false };
  let reachable = true;
  const unfinished = await getDb().clipRender.findMany({
    where: { ...where, status: { in: [...ACTIVE] } },
    select: { id: true },
  });
  for (const { id } of unfinished) reachable = (await trySyncRender(id)) && reachable;

  const renders = await getDb().clipRender.findMany({
    where,
    include: renderInclude,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 200,
  });
  const selections = await getDb().clipSelection.findMany({
    where: { id: { in: renders.flatMap((r) => (r.clipSelectionId ? [r.clipSelectionId] : [])) } },
    select: { id: true, startMs: true, endMs: true },
  });
  const current = new Map(selections.map((s) => [s.id, s]));
  return {
    queueReachable: reachable,
    renders: renders.map((render) => {
      const selection = render.clipSelectionId ? current.get(render.clipSelectionId) : undefined;
      return {
        ...toView(render, projectId),
        // The clip was trimmed again after this file was cut.
        outOfDate: Boolean(
          selection && (selection.startMs !== render.startMs || selection.endMs !== render.endMs),
        ),
      };
    }),
  };
}

export async function getRender(userId: string, projectId: string, renderId: string) {
  const render = await ownedRender(userId, projectId, renderId);
  if (isActive(render.status)) await trySyncRender(render.id);
  return toView(await ownedRender(userId, projectId, renderId), projectId);
}

/** The stored file to send, only once it has passed every check. */
export async function getRenderFile(
  userId: string,
  projectId: string,
  renderId: string,
  kind: "video" | "thumbnail",
) {
  const render = await ownedRender(userId, projectId, renderId);
  const key = kind === "video" ? render.storageKey : render.thumbnailKey;
  if (render.status !== "SUCCEEDED" || !key) {
    throw new AppError("not_found", "This clip is not ready.", 404);
  }
  const name =
    render.title
      .replace(/[^\p{L}\p{N} ._-]+/gu, "")
      .trim()
      .slice(0, 80) || "clip";
  return { key, downloadName: `${name}.mp4` };
}

/** Runs a failed render again with the same settings. */
export async function retryRender(userId: string, projectId: string, renderId: string) {
  const render = await ownedRender(userId, projectId, renderId);
  if (render.status !== "FAILED") {
    throw new AppError("conflict", "Only a failed clip can be retried.", 409);
  }
  try {
    const updated = await getDb().clipRender.updateMany({
      where: { id: render.id, status: "FAILED" },
      data: {
        status: "PENDING",
        attempt: { increment: 1 },
        stage: null,
        progress: 0,
        errorCode: null,
        errorMessage: null,
        log: Prisma.DbNull,
        completedAt: null,
      },
    });
    if (updated.count === 0) throw new AppError("conflict", "This clip was already retried.", 409);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new AppError("conflict", "The same clip is already being rendered.", 409);
    }
    throw error;
  }
  await trySyncRender(render.id);
}

/** Removes a clip and its files. A clip that is still rendering has to finish first. */
export async function deleteRender(userId: string, projectId: string, renderId: string) {
  const render = await ownedRender(userId, projectId, renderId);
  if (isActive(render.status)) {
    throw new AppError("conflict", "This clip is still rendering. Wait for it to finish.", 409);
  }
  await removeRender(render);
}

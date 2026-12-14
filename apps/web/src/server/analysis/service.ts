/**
 * AI analysis of a ready video: starting it, following its job and saving the result.
 * Every function that takes a user id scopes its queries by it.
 */
import "server-only";
import { createHash, randomUUID } from "node:crypto";
import {
  analysisOptionsSchema,
  analysisProgressSchema,
  analysisRequestSchema,
  analysisResultSchema,
  DEFAULT_CAPTION_PRESET,
  analyzeJobPayloadSchema,
  JOB_NAMES,
  parseAnalysisFailure,
  transcriptSchema,
  type AnalysisErrorCode,
  type UsageEntry,
} from "@clipping/shared";
import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import { assertCanAnalyze, jobPriority } from "../billing/entitlements";
import { withUserLock } from "../billing/lock";
import { getDb } from "../db";
import { getEnv } from "../env";
import { AppError, notFound } from "../errors";
import { recordJob } from "../projects/jobs";
import { getMediaQueue } from "../queue";
import { projectFolder, readText } from "../storage";
import { getCapabilities } from "./capabilities";

export const analysisJobId = (analysisId: string) => `analyze-${analysisId}`;

/** Model services fail briefly and often enough to be worth waiting out. */
const ANALYSIS_RETRY = { attempts: 4, backoff: { type: "exponential", delay: 30_000 } };
const ACTIVE = ["PENDING", "RUNNING"] as const;
const MAX_CLIPS_PER_COMPOSITION = 100;

const analysisInclude = {
  sourceVideo: { include: { project: true } },
} satisfies Prisma.VideoAnalysisInclude;
type Analysis = Prisma.VideoAnalysisGetPayload<{ include: typeof analysisInclude }>;

async function ownedProject(userId: string, projectId: string) {
  if (!z.uuid().safeParse(projectId).success) throw notFound();
  const project = await getDb().project.findFirst({
    where: { id: projectId, userId, deletedAt: null },
    include: {
      sourceVideo: { include: { metadata: true } },
      compositions: {
        where: { deletedAt: null },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: 1,
      },
    },
  });
  if (!project?.sourceVideo) throw notFound();
  return { ...project, sourceVideo: project.sourceVideo };
}

export function defaultOptions() {
  const env = getEnv();
  return {
    minClipSeconds: env.CLIP_MIN_SECONDS,
    maxClipSeconds: env.CLIP_MAX_SECONDS,
    maxClips: env.CLIP_MAX_COUNT,
  };
}

/** Creates an analysis and queues it. Only one may be unfinished per video. */
export async function startAnalysis(userId: string, projectId: string, input: unknown = {}) {
  const request = analysisRequestSchema.safeParse(input);
  if (!request.success) throw new AppError("invalid_request", "Invalid settings.", 400);
  const { fresh, ...chosen } = request.data;
  const options = analysisOptionsSchema.safeParse({ ...defaultOptions(), ...chosen });
  if (!options.success) {
    const issue = options.error.issues[0];
    throw new AppError(
      "invalid_request",
      `Check the clip settings. ${issue?.path.join(".")}: ${issue?.message}`,
      400,
    );
  }

  const project = await ownedProject(userId, projectId);
  const { sourceVideo } = project;
  const durationMs = sourceVideo.metadata?.durationMs;
  if (project.status !== "READY" || !durationMs) {
    throw new AppError("conflict", "The video is not ready to be analyzed yet.", 409);
  }
  const limit = getEnv().ANALYSIS_MAX_MINUTES;
  if (durationMs > limit * 60_000) {
    throw new AppError("invalid_request", `Only videos up to ${limit} minutes are analyzed.`, 400);
  }
  const capabilities = await getCapabilities();
  if (!capabilities) {
    throw new AppError("conflict", "The video processor can't be reached. Try again soon.", 503);
  }
  if (!capabilities.transcription || !capabilities.llm) {
    throw new AppError(
      "not_configured",
      "AI analysis isn't set up: a transcription service and a language model are needed.",
      503,
    );
  }

  // Checked under a lock so two requests together cannot spend the same allowance twice.
  const id = await withUserLock(userId, async () => {
    const { maxClips } = await assertCanAnalyze(userId, durationMs, options.data.maxClips);
    const previous = await getDb().videoAnalysis.findFirst({
      where: { sourceVideoId: sourceVideo.id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { runId: true },
    });
    try {
      const created = await getDb().videoAnalysis.create({
        data: {
          sourceVideoId: sourceVideo.id,
          // Never ask for more clips than the plan has left this month.
          options: { ...options.data, maxClips },
          runId: fresh ? randomUUID() : (previous?.runId ?? null),
          provider: "processor",
          model: capabilities.llm,
        },
        select: { id: true },
      });
      return created.id;
    } catch (error) {
      // The partial unique index: another request got there first.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new AppError("conflict", "This video is already being analyzed.", 409);
      }
      throw error;
    }
  });
  // If the queue is down the analysis stays pending and maintenance queues it later.
  await trySyncAnalysis(id);
  return { id };
}

/** Called when a video becomes ready. Never fails the caller. */
export async function autoAnalyze(userId: string, projectId: string): Promise<void> {
  if (getEnv().ANALYSIS_AUTO !== "true") return;
  try {
    const project = await ownedProject(userId, projectId);
    const existing = await getDb().videoAnalysis.count({
      where: { sourceVideoId: project.sourceVideo.id },
    });
    if (existing === 0) await startAnalysis(userId, projectId);
  } catch (error) {
    // Not set up, or too long: the project page explains and offers the button.
    if (error instanceof AppError) return;
    console.error(`[analysis] Could not start automatically for ${projectId}:`, error);
  }
}

/** Adds each paid model call to the ledger once, however often it is reported. */
async function recordUsage(analysis: Analysis, entries: UsageEntry[]) {
  if (entries.length === 0) return;
  const { userId, id: projectId } = analysis.sourceVideo.project;
  const key = (entry: UsageEntry) => `${projectId}:${entry.id}`;
  await getDb().$transaction([
    getDb().aiUsage.createMany({
      data: entries.map((entry) => ({
        userId,
        projectId,
        analysisId: analysis.id,
        operation: entry.operation,
        provider: entry.provider,
        model: entry.model,
        audioMs: entry.audioSeconds === null ? null : Math.round(entry.audioSeconds * 1000),
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        costUsd: entry.costUsd,
        idempotencyKey: key(entry),
      })),
      skipDuplicates: true,
    }),
    getDb().usageRecord.createMany({
      data: entries
        .filter((entry) => entry.audioSeconds !== null)
        .map((entry) => ({
          userId,
          projectId,
          kind: "TRANSCRIPTION_MS" as const,
          quantity: BigInt(Math.round(entry.audioSeconds! * 1000)),
          idempotencyKey: `transcription:${key(entry)}`,
        })),
      skipDuplicates: true,
    }),
  ]);
}

async function failAnalysis(analysis: Analysis, code: AnalysisErrorCode, message: string) {
  await getDb().videoAnalysis.updateMany({
    where: { id: analysis.id, status: { in: [...ACTIVE] } },
    data: { status: "FAILED", errorCode: code, errorMessage: message, completedAt: new Date() },
  });
}

/** Saves the transcript and ranked suggestions in one transaction. */
async function acceptAnalysis(analysis: Analysis, raw: unknown) {
  const result = analysisResultSchema.parse(raw);
  const { sourceVideo } = analysis;
  const { id: projectId, userId } = sourceVideo.project;
  const folder = `${projectFolder(userId, projectId)}/analysis/`;
  // Paid for whatever happens next.
  await recordUsage(analysis, result.usage);

  let transcript: z.infer<typeof transcriptSchema> | null = null;
  let hash = "";
  if (result.transcriptKey) {
    const text = result.transcriptKey.startsWith(folder)
      ? await readText(result.transcriptKey)
      : null;
    if (text === null) {
      await failAnalysis(analysis, "analysis_failed", "The transcript couldn't be read. Retry.");
      return;
    }
    transcript = transcriptSchema.parse(JSON.parse(text));
    hash = createHash("sha256").update(text).digest("hex");
  }

  const ms = (seconds: number) => Math.round(seconds * 1000);
  await getDb().$transaction(
    async (tx) => {
      const claimed = await tx.videoAnalysis.updateMany({
        where: { id: analysis.id, status: { in: [...ACTIVE] } },
        data: {
          status: "SUCCEEDED",
          stage: null,
          progress: 100,
          completedAt: new Date(),
          notice: result.notice,
          language: result.language,
          model: result.models.llm,
          transcriptionModel: result.models.transcription,
          visionModel: result.models.vision,
          visionFailed: result.visionFailed,
          visual: result.visual,
          rejected: result.rejected,
          promptVersions: result.promptVersions,
          scoringVersion: result.scoringVersion,
        },
      });
      if (claimed.count === 0) return;

      if (transcript) {
        const same = await tx.transcription.findFirst({
          where: { sourceVideoId: sourceVideo.id, contentHash: hash, status: "SUCCEEDED" },
          select: { id: true },
        });
        const transcriptionId =
          same?.id ??
          (
            await tx.transcription.create({
              data: {
                sourceVideoId: sourceVideo.id,
                status: "SUCCEEDED",
                language: transcript.language,
                model: result.models.transcription,
                contentHash: hash,
              },
              select: { id: true },
            })
          ).id;
        if (!same) {
          const rows = transcript.sentences.map((sentence, position) => ({
            transcriptionId,
            position,
            startMs: ms(sentence.start),
            endMs: ms(sentence.end),
            text: sentence.text,
            speaker: sentence.speaker,
            confidence: sentence.confidence,
            words: sentence.words.map((word) => ({
              startMs: ms(word.start),
              endMs: ms(word.end),
              text: word.text,
              confidence: word.confidence,
            })),
          }));
          for (let from = 0; from < rows.length; from += 500) {
            await tx.transcriptSegment.createMany({ data: rows.slice(from, from + 500) });
          }
        }
        await tx.videoAnalysis.update({ where: { id: analysis.id }, data: { transcriptionId } });
      }

      const durationMs =
        (await tx.videoMetadata.findUnique({ where: { sourceVideoId: sourceVideo.id } }))
          ?.durationMs ?? 0;
      const suggested = await tx.suggestedClip.createMany({
        data: result.clips
          // The processor validates too; nothing outside the video is ever stored.
          .filter((clip) => ms(clip.startTime) < Math.min(ms(clip.endTime), durationMs))
          .map((clip) => ({
            analysisId: analysis.id,
            sourceVideoId: sourceVideo.id,
            rank: clip.rank,
            title: clip.title,
            startMs: ms(clip.startTime),
            endMs: Math.min(ms(clip.endTime), durationMs),
            score: clip.engagementScore,
            hook: clip.hook,
            reason: clip.reason,
            category: clip.category,
            openingText: clip.openingText,
            transcript: clip.transcript,
            scores: clip.scores,
            contextNote: clip.contextNote,
            overlapsRank: clip.overlapsRank,
          })),
      });
      await tx.usageRecord.createMany({
        data: [
          {
            userId,
            projectId,
            kind: "ANALYSIS",
            quantity: 1n,
            idempotencyKey: `analysis:${analysis.id}`,
          },
          {
            userId,
            projectId,
            kind: "CLIP_SUGGESTED",
            quantity: BigInt(suggested.count),
            idempotencyKey: `clips-suggested:${analysis.id}`,
          },
        ],
        skipDuplicates: true,
      });
    },
    // A long transcript is thousands of rows.
    { timeout: 60_000 },
  );
}

/** Queues a missing job, copies progress, and saves a finished result. Safe to repeat. */
async function syncAnalysis(analysis: Analysis): Promise<void> {
  const { sourceVideo } = analysis;
  const { project } = sourceVideo;
  if (!ACTIVE.some((status) => status === analysis.status)) return;
  if (project.deletedAt || !sourceVideo.verifiedAt || !sourceVideo.storageKey) return;

  const jobId = analysisJobId(analysis.id);
  const queue = getMediaQueue();
  let job = await queue.getJob(jobId);
  if (!job) {
    await queue.add(
      JOB_NAMES.analyze,
      analyzeJobPayloadSchema.parse({
        sourceKey: sourceVideo.storageKey,
        analysisPrefix: `${projectFolder(project.userId, project.id)}/analysis`,
        options: analysis.options,
        freshId: analysis.runId,
      }),
      { jobId, priority: await jobPriority(project.userId), ...ANALYSIS_RETRY },
    );
    await recordJob(project.id, "ANALYZE", jobId, "PENDING");
    return;
  }
  const state = await job.getState();
  // Read again: it may have moved on between the two calls.
  job = await queue.getJob(jobId);
  if (!job) return;
  const progress = analysisProgressSchema.safeParse(job.progress);
  if (progress.success) await recordUsage(analysis, progress.data.usage);

  if (state === "completed") {
    await acceptAnalysis(analysis, job.returnvalue);
    await recordJob(project.id, "ANALYZE", jobId, "SUCCEEDED");
  } else if (state === "failed") {
    const { code, message } = parseAnalysisFailure(job.failedReason ?? "");
    await failAnalysis(analysis, code, message);
    await recordJob(project.id, "ANALYZE", jobId, "FAILED", message);
  } else {
    if (state === "active") await recordJob(project.id, "ANALYZE", jobId, "RUNNING");
    await getDb().videoAnalysis.updateMany({
      where: { id: analysis.id, status: { in: [...ACTIVE] } },
      data: {
        status: state === "active" ? "RUNNING" : "PENDING",
        // "delayed" means an attempt failed and another is scheduled.
        stage: state === "delayed" ? "retrying" : progress.data?.stage,
        progress: progress.data?.percent,
      },
    });
  }
}

export async function trySyncAnalysis(analysisId: string): Promise<boolean> {
  try {
    const analysis = await getDb().videoAnalysis.findUnique({
      where: { id: analysisId },
      include: analysisInclude,
    });
    if (analysis) await syncAnalysis(analysis);
    return true;
  } catch (error) {
    console.error(`[analysis] Status check failed for ${analysisId}:`, error);
    return false;
  }
}

export async function advancePendingAnalyses(): Promise<void> {
  const pending = await getDb().videoAnalysis.findMany({
    where: { status: { in: [...ACTIVE] }, sourceVideo: { project: { deletedAt: null } } },
    select: { id: true },
    orderBy: { updatedAt: "asc" },
    take: 100,
  });
  for (const { id } of pending) await trySyncAnalysis(id);
}

/**
 * The latest run (whatever its state) and the suggestions of the latest successful one,
 * so earlier results stay visible while a rerun is working or after it fails.
 */
export async function getAnalysis(userId: string, projectId: string) {
  const project = await ownedProject(userId, projectId);
  const sourceVideoId = project.sourceVideo.id;
  const newest = {
    where: { sourceVideoId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  } satisfies Prisma.VideoAnalysisFindFirstArgs;

  let latest = await getDb().videoAnalysis.findFirst(newest);
  let reachable = true;
  if (latest && ACTIVE.some((status) => status === latest!.status)) {
    reachable = await trySyncAnalysis(latest.id);
    latest = await getDb().videoAnalysis.findFirst(newest);
  }
  const succeeded = await getDb().videoAnalysis.findFirst({
    ...newest,
    where: { sourceVideoId, status: "SUCCEEDED" },
    include: { suggestions: { orderBy: { rank: "asc" } } },
  });
  const composition = project.compositions[0];
  const added = composition
    ? await getDb().clipSelection.findMany({
        where: { compositionId: composition.id, suggestedClipId: { not: null } },
        select: { suggestedClipId: true },
      })
    : [];
  const addedIds = new Set(added.map((clip) => clip.suggestedClipId));
  const spent = await getDb().aiUsage.aggregate({
    where: { userId, projectId },
    _sum: { costUsd: true },
    _count: { _all: true, costUsd: true },
  });
  const active = latest && ACTIVE.some((status) => status === latest!.status);
  const defaults = defaultOptions();

  return {
    // Only needed to offer the button, so not asked while a run is in progress.
    capabilities: active ? null : await getCapabilities(),
    queueReachable: reachable,
    defaults,
    latest: latest && {
      id: latest.id,
      status: latest.status,
      stage: latest.stage,
      progress: latest.progress,
      errorMessage: latest.errorMessage,
    },
    result: succeeded && {
      id: succeeded.id,
      completedAt: succeeded.completedAt?.toISOString() ?? null,
      notice: succeeded.notice,
      language: succeeded.language,
      visionUsed: Boolean(succeeded.visionModel) && !succeeded.visionFailed,
      visionFailed: succeeded.visionFailed,
      model: succeeded.model,
      transcriptionModel: succeeded.transcriptionModel,
      clips: succeeded.suggestions.map((clip) => ({
        id: clip.id,
        rank: clip.rank,
        title: clip.title,
        startMs: clip.startMs,
        endMs: clip.endMs,
        score: clip.score,
        category: clip.category,
        hook: clip.hook,
        reason: clip.reason,
        openingText: clip.openingText,
        transcript: clip.transcript,
        scores: clip.scores as Record<string, number | null> | null,
        contextNote: clip.contextNote,
        overlapsRank: clip.overlapsRank,
        added: addedIds.has(clip.id),
      })),
    },
    cost: {
      calls: spent._count._all,
      /** Calls without a configured price are not in the total. */
      unpriced: spent._count._all - spent._count.costUsd,
      usd: Number(spent._sum.costUsd ?? 0),
    },
  };
}

export type AnalysisView = Awaited<ReturnType<typeof getAnalysis>>;

/** What the project page needs for its step list; the caller has already checked ownership. */
export async function getAnalysisSummary(sourceVideoId: string) {
  const [latest, finished] = await Promise.all([
    getDb().videoAnalysis.findFirst({
      where: { sourceVideoId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { status: true, stage: true },
    }),
    getDb().videoAnalysis.findFirst({
      where: { sourceVideoId, status: "SUCCEEDED" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true },
    }),
  ]);
  return { latest, resultId: finished?.id ?? null };
}

/** Puts a suggestion on the timeline, using the user's editing preferences. */
export async function addSuggestionToClips(userId: string, projectId: string, clipId: string) {
  const project = await ownedProject(userId, projectId);
  const composition = project.compositions[0];
  if (!composition || !z.uuid().safeParse(clipId).success) throw notFound();
  // The suggestion must come from this project's own video.
  const suggestion = await getDb().suggestedClip.findFirst({
    where: { id: clipId, sourceVideoId: project.sourceVideo.id },
  });
  if (!suggestion) throw notFound();
  const profile = await getDb().profile.findUnique({ where: { userId } });

  await getDb().$transaction(async (tx) => {
    // Taking the version first makes concurrent additions run one after the other.
    await tx.clipComposition.update({
      where: { id: composition.id },
      data: { version: { increment: 1 } },
    });
    const clips = await tx.clipSelection.findMany({
      where: { compositionId: composition.id },
      select: { suggestedClipId: true, position: true },
    });
    if (clips.some((clip) => clip.suggestedClipId === suggestion.id)) return;
    if (clips.length >= MAX_CLIPS_PER_COMPOSITION) {
      throw new AppError("conflict", "This project already has the most clips it can hold.", 409);
    }
    await tx.clipSelection.create({
      data: {
        compositionId: composition.id,
        suggestedClipId: suggestion.id,
        title: suggestion.title,
        startMs: suggestion.startMs,
        endMs: suggestion.endMs,
        position: Math.max(-1, ...clips.map((clip) => clip.position)) + 1,
        aspectRatio: profile?.defaultAspectRatio ?? "9:16",
        captionsEnabled: profile?.defaultCaptions ?? true,
        captionStyle: DEFAULT_CAPTION_PRESET,
        captionPosition: "bottom",
        selected: true,
      },
    });
  });
}

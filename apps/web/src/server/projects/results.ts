/**
 * Owner-scoped, paginated reads of processing results. The rendering engine that will
 * write exports is not built yet.
 */
import "server-only";
import { getDb } from "../db";
import { pageArgs, toPage, type Page, type PageInput } from "../pagination";
import { getProject } from "./service";

const empty = <T>(): Page<T> => ({ items: [], nextCursor: null });

/** Segments of the transcript behind the latest successful analysis, in spoken order. */
export async function listTranscriptSegments(userId: string, projectId: string, page?: PageInput) {
  const { sourceVideoId } = await getProject(userId, projectId);
  const { limit, args } = pageArgs(page);
  const analysis = await getDb().videoAnalysis.findFirst({
    where: { sourceVideoId, status: "SUCCEEDED", transcriptionId: { not: null } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  if (!analysis?.transcriptionId) return empty<never>();
  const rows = await getDb().transcriptSegment.findMany({
    where: { transcriptionId: analysis.transcriptionId },
    orderBy: { position: "asc" },
    omit: { words: true },
    ...args,
  });
  return toPage(rows, limit);
}

/** Suggestions of the newest successful analysis, best first. */
export async function listSuggestedClips(userId: string, projectId: string, page?: PageInput) {
  const { sourceVideoId } = await getProject(userId, projectId);
  const { limit, args } = pageArgs(page);
  const latest = await getDb().videoAnalysis.findFirst({
    where: { sourceVideoId, status: "SUCCEEDED" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  if (!latest) return empty<never>();
  const rows = await getDb().suggestedClip.findMany({
    where: { analysisId: latest.id },
    orderBy: { rank: "asc" },
    ...args,
  });
  return toPage(rows, limit);
}

export async function listExports(userId: string, projectId: string, page?: PageInput) {
  await getProject(userId, projectId);
  const { limit, args } = pageArgs(page);
  const rows = await getDb().export.findMany({
    where: { composition: { projectId, project: { userId } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...args,
  });
  return toPage(rows, limit);
}

export async function listProcessingJobs(userId: string, projectId: string, page?: PageInput) {
  await getProject(userId, projectId);
  const { limit, args } = pageArgs(page);
  const rows = await getDb().processingJob.findMany({
    where: { projectId, project: { userId } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...args,
  });
  return toPage(rows, limit);
}

import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import type { ProcessorHeartbeat } from "@clipping/shared";
import { redact } from "./error-reporting";
import { readHeartbeats } from "./heartbeats";
import { getMediaQueue } from "./queue";

/** True when the request carries `Authorization: Bearer <secret>`. Compares in constant time. */
export function hasBearer(request: Request, secret: string | undefined): boolean {
  if (!secret) return false;
  const header = request.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given), digest(secret));
}

export interface QueueReport {
  status: "ok" | "degraded";
  counts: Record<string, number>;
  oldestWaitingSeconds: number | null;
  processors: ProcessorHeartbeat[];
  recentFailures: {
    id: string | undefined;
    job: string;
    attempts: number;
    failedAt: string | null;
    reason: string;
  }[];
}

const COUNT_STATES = [
  "waiting",
  "prioritized",
  "active",
  "delayed",
  "failed",
  "completed",
  "waiting-children",
] as const;

/**
 * What an operator needs to judge the queue: how much is waiting, running and failed, how long
 * the oldest job has waited, which processors are alive, and why recent jobs failed. Job
 * payloads are never included: they hold storage keys and user identifiers.
 */
export async function getQueueReport(now = Date.now()): Promise<QueueReport> {
  const queue = getMediaQueue();
  const [counts, processors, waiting, failed] = await Promise.all([
    queue.getJobCounts(...COUNT_STATES),
    readHeartbeats(),
    queue.getJobs(["waiting", "prioritized"], 0, 99, true),
    queue.getFailed(0, 19),
  ]);
  const oldest = waiting.reduce<number | null>(
    (min, job) => (min === null || job.timestamp < min ? job.timestamp : min),
    null,
  );
  const alive = processors.some((beat) => beat.workerRunning);
  return {
    status: alive ? "ok" : "degraded",
    counts,
    oldestWaitingSeconds: oldest === null ? null : Math.max(0, Math.round((now - oldest) / 1000)),
    processors,
    recentFailures: failed.map((job) => ({
      id: job.id,
      job: job.name,
      attempts: job.attemptsMade,
      failedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
      reason: redact(job.failedReason ?? "").slice(0, 300),
    })),
  };
}

import "server-only";
import type { JobType, TaskStatus } from "@/generated/prisma/enums";
import { getDb } from "../db";

/** Mirrors a queue job into PostgreSQL, which outlives Redis's retention. */
export async function recordJob(
  projectId: string,
  type: JobType,
  queueJobId: string,
  status: TaskStatus,
  errorMessage: string | null = null,
) {
  const db = getDb();
  const finishedAt = status === "SUCCEEDED" || status === "FAILED" ? new Date() : null;
  const data = { status, errorMessage, finishedAt };
  const created = await db.processingJob.createMany({
    data: [{ projectId, type, queueJobId, ...data }],
    skipDuplicates: true,
  });
  if (created.count) return;
  await db.processingJob.updateMany({
    // A late "running" report must not overwrite a finished job.
    where: { queueJobId, status: status === "RUNNING" ? "PENDING" : { not: status } },
    data,
  });
}

import "server-only";
import { advancePendingAnalyses } from "./analysis/service";
import { advancePendingRenders, removeExpiredPreviews } from "./clips/service";
import { advanceBilling } from "./billing/service";
import { advancePendingExports, removeExpiredExports } from "./exports/service";
import { getDb } from "./db";
import { getEnv } from "./env";
import { purgeProject, syncProject } from "./projects/service";
import { summaryInclude, toProjectSummary } from "./projects/view";
import { getRedis } from "./redis";

const INTERVAL_MS = 60_000;
const BATCH = 100;

/** Removes uploads nobody finished: their parts, objects and records. */
export async function removeAbandonedUploads(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - getEnv().UPLOAD_EXPIRY_HOURS * 3_600_000);
  const stale = await getDb().project.findMany({
    where: { status: "UPLOADING", updatedAt: { lt: cutoff } },
    select: { id: true, userId: true },
    take: BATCH,
  });
  let removed = 0;
  for (const { id, userId } of stale) {
    try {
      await purgeProject(userId, id);
      removed += 1;
    } catch (error) {
      console.error(`[maintenance] Could not remove abandoned upload ${id}:`, error);
    }
  }
  return removed;
}

/** Moves imports and processing along even when nobody is looking at them. */
export async function advancePendingProjects(): Promise<void> {
  let cursor: string | undefined;
  for (;;) {
    const projects = await getDb().project.findMany({
      where: { status: { in: ["IMPORTING", "PROCESSING"] }, deletedAt: null },
      include: summaryInclude,
      orderBy: { id: "asc" },
      take: BATCH,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    for (const project of projects) {
      try {
        await syncProject(toProjectSummary(project));
      } catch (error) {
        console.error(`[maintenance] Could not check project ${project.id}:`, error);
      }
    }
    if (projects.length < BATCH) return;
    cursor = projects.at(-1)!.id;
  }
}

/**
 * One pass. The Redis lock lets only one web instance run it at a time. Resolves to false when
 * another instance holds the lock and nothing was done.
 */
export async function runMaintenance(): Promise<boolean> {
  const locked = await getRedis().set("clipping:maintenance", "1", "PX", INTERVAL_MS - 5000, "NX");
  if (!locked) return false;
  await advancePendingProjects();
  await advancePendingAnalyses();
  await advancePendingRenders();
  await advancePendingExports();
  await removeExpiredPreviews();
  await removeExpiredExports();
  await advanceBilling();
  await removeAbandonedUploads();
  return true;
}

export function startMaintenance(): void {
  if (getEnv().MAINTENANCE_IN_PROCESS === "false") return;
  let running = false;
  setInterval(() => {
    if (running) return;
    running = true;
    runMaintenance()
      .catch((error: unknown) => console.error("[maintenance] Run failed:", error))
      .finally(() => (running = false));
  }, INTERVAL_MS).unref();
}

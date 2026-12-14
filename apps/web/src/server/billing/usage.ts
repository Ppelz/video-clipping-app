import "server-only";
import { USAGE_METERS, type UsageLine, type UsageMeter } from "@clipping/shared";
import { getDb } from "../db";
import type { UsagePeriod } from "./period";

export interface Measure {
  used: number;
  /** Work accepted but not finished, so a burst of requests cannot all pass the same check. */
  inFlight: number;
}
export type Measures = Record<UsageMeter, Measure>;

const ACTIVE = ["PENDING", "RUNNING"] as const;
const MINUTE_MS = 60_000;

/**
 * What a person has used in the period. Allowances are counted from the append-only ledger,
 * which a retried job writes to only once (each entry has a key made from the thing it counts).
 * Projects and storage are counted live: they are what exists now, not what happened.
 */
export async function measureUsage(userId: string, period: UsagePeriod): Promise<Measures> {
  const db = getDb();
  const inPeriod = { gte: period.start, lt: period.end };
  const [ledger, projects, sources, renders, exports, analyses, rendersRunning, exportsRunning] =
    await Promise.all([
      db.usageRecord.groupBy({
        by: ["kind"],
        where: { userId, createdAt: inPeriod },
        _sum: { quantity: true },
      }),
      db.project.count({ where: { userId, deletedAt: null } }),
      // Recently deleted projects still occupy storage until they are purged.
      db.sourceVideo.aggregate({ where: { project: { userId } }, _sum: { sizeBytes: true } }),
      db.clipRender.aggregate({
        where: { status: "SUCCEEDED", preview: false, sourceVideo: { project: { userId } } },
        _sum: { sizeBytes: true },
      }),
      db.export.aggregate({
        where: {
          status: "SUCCEEDED",
          filesRemovedAt: null,
          composition: { project: { userId } },
        },
        _sum: { sizeBytes: true },
      }),
      db.videoAnalysis.findMany({
        where: { status: { in: [...ACTIVE] }, sourceVideo: { project: { userId } } },
        select: {
          options: true,
          sourceVideo: { select: { metadata: { select: { durationMs: true } } } },
        },
      }),
      db.clipRender.count({
        where: {
          status: { in: [...ACTIVE] },
          preview: false,
          sourceVideo: { project: { userId } },
        },
      }),
      db.export.count({
        where: { status: { in: [...ACTIVE] }, composition: { project: { userId } } },
      }),
    ]);

  const sum = (kind: string) => Number(ledger.find((row) => row.kind === kind)?._sum.quantity ?? 0);
  const clipsAsked = analyses.reduce((total, a) => {
    const asked = (a.options as { maxClips?: unknown } | null)?.maxClips;
    return total + (typeof asked === "number" ? asked : 0);
  }, 0);
  const durationsAnalysing = analyses.reduce(
    (total, a) => total + (a.sourceVideo.metadata?.durationMs ?? 0),
    0,
  );
  const bytes = (value: bigint | null) => Number(value ?? 0n);

  return {
    projects: { used: projects, inFlight: 0 },
    uploadMinutes: { used: sum("VIDEO_MS") / MINUTE_MS, inFlight: 0 },
    processedMinutes: {
      used: sum("TRANSCRIPTION_MS") / MINUTE_MS,
      inFlight: durationsAnalysing / MINUTE_MS,
    },
    analyses: { used: sum("ANALYSIS"), inFlight: analyses.length },
    aiClips: { used: sum("CLIP_SUGGESTED"), inFlight: clipsAsked },
    renders: { used: sum("RENDER"), inFlight: rendersRunning },
    exports: { used: sum("EXPORT"), inFlight: exportsRunning },
    storage: {
      used:
        bytes(sources._sum.sizeBytes) +
        bytes(renders._sum.sizeBytes) +
        bytes(exports._sum.sizeBytes),
      inFlight: 0,
    },
  };
}

export function toUsageLines(
  measures: Measures,
  limitOf: (meter: UsageMeter) => number | null,
): UsageLine[] {
  return USAGE_METERS.map((meter) => ({
    meter,
    used: round(measures[meter].used),
    inFlight: round(measures[meter].inFlight),
    limit: limitOf(meter),
  }));
}

const round = (value: number) => Math.round(value * 10) / 10;

/** Writes one ledger entry. Doing it twice for the same key changes nothing. */
export async function recordUsage(entry: {
  userId: string;
  projectId: string | null;
  kind: "CLIP_SUGGESTED" | "RENDER" | "EXPORT";
  quantity: number;
  key: string;
}): Promise<void> {
  await getDb().usageRecord.createMany({
    data: [
      {
        userId: entry.userId,
        projectId: entry.projectId,
        kind: entry.kind,
        quantity: BigInt(entry.quantity),
        idempotencyKey: entry.key,
      },
    ],
    skipDuplicates: true,
  });
}

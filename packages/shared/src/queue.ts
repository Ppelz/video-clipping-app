/**
 * Queue contract between the web app (producer) and the processor (consumer).
 * The processor mirrors these names; contracts/queue.json keeps both in step.
 */
import { z } from "zod";
import { aiCapabilitiesSchema } from "./analysis";

export const MEDIA_QUEUE_NAME = "media-processing";

/**
 * Each running processor writes `<prefix><instance id>` to Redis every few seconds with a short
 * expiry. The web app reads these to tell whether anything is consuming the queue, without
 * needing a network path to the processor.
 */
export const PROCESSOR_HEARTBEAT_PREFIX = "clipping:processor:heartbeat:";
export const PROCESSOR_HEARTBEAT_TTL_SECONDS = 30;

export const processorHeartbeatSchema = z.object({
  instance: z.string(),
  startedAt: z.string(),
  workerRunning: z.boolean(),
  concurrency: z.number().int(),
  active: z.number().int(),
  release: z.string().nullable(),
  /** Which AI services this processor has configured (model names, never keys). */
  capabilities: aiCapabilitiesSchema,
});

export type ProcessorHeartbeat = z.infer<typeof processorHeartbeatSchema>;

export const JOB_NAMES = {
  import: "video.import",
  process: "video.process",
  analyze: "video.analyze",
  render: "video.render",
  export: "video.export",
} as const;

export type JobName = (typeof JOB_NAMES)[keyof typeof JOB_NAMES];

export const DEFAULT_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: "exponential", delay: 2000 },
  removeOnComplete: { age: 24 * 60 * 60, count: 1000 },
  removeOnFail: { age: 7 * 24 * 60 * 60 },
} as const;

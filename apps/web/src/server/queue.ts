import "server-only";
import { DEFAULT_JOB_OPTIONS, MEDIA_QUEUE_NAME } from "@clipping/shared";
import { Queue } from "bullmq";
import { getRedis } from "./redis";

const globalForQueue = globalThis as unknown as { mediaQueue?: Queue };

export function getMediaQueue(): Queue {
  globalForQueue.mediaQueue ??= new Queue(MEDIA_QUEUE_NAME, {
    connection: getRedis(),
    defaultJobOptions: DEFAULT_JOB_OPTIONS,
  });
  return globalForQueue.mediaQueue;
}

export async function closeMediaQueue(): Promise<void> {
  await globalForQueue.mediaQueue?.close();
  globalForQueue.mediaQueue = undefined;
}

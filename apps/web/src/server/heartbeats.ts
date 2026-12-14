import "server-only";
import {
  PROCESSOR_HEARTBEAT_PREFIX,
  processorHeartbeatSchema,
  type AiCapabilities,
  type ProcessorHeartbeat,
} from "@clipping/shared";
import { getRedis } from "./redis";

/**
 * The processors that have written a heartbeat in the last few seconds. This is how the web app
 * learns whether anything is consuming the queue, and what AI services it has, without needing
 * a network path to the processor. Expired heartbeats disappear from Redis by themselves.
 */
export async function readHeartbeats(): Promise<ProcessorHeartbeat[]> {
  const redis = getRedis();
  const keys: string[] = [];
  let cursor = "0";
  do {
    const [next, batch] = await redis.scan(cursor, "MATCH", `${PROCESSOR_HEARTBEAT_PREFIX}*`, "COUNT", 100);
    cursor = next;
    keys.push(...batch);
  } while (cursor !== "0" && keys.length < 200);
  if (keys.length === 0) return [];

  const values = await redis.mget(keys);
  const beats: ProcessorHeartbeat[] = [];
  for (const value of values) {
    if (!value) continue;
    try {
      beats.push(processorHeartbeatSchema.parse(JSON.parse(value)));
    } catch {
      // A heartbeat from an incompatible version is ignored rather than trusted.
    }
  }
  return beats.sort((a, b) => a.instance.localeCompare(b.instance));
}

/** Capabilities from the first processor whose worker is running, or null if none is. */
export async function capabilitiesFromHeartbeats(): Promise<AiCapabilities | null> {
  const beat = (await readHeartbeats()).find((item) => item.workerRunning);
  return beat?.capabilities ?? null;
}

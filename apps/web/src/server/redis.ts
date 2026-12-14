import "server-only";
import { Redis } from "ioredis";
import { getEnv } from "./env";

const globalForRedis = globalThis as unknown as { redis?: Redis };

/** Shared connection for commands and queue producers. Fails fast when Redis is down. */
export function getRedis(): Redis {
  if (!globalForRedis.redis) {
    const redis = new Redis(getEnv().REDIS_URL, {
      maxRetriesPerRequest: 1,
      connectTimeout: 3000,
    });
    redis.on("error", (error) => console.error("[redis]", error.message));
    globalForRedis.redis = redis;
  }
  return globalForRedis.redis;
}

export async function closeRedis(): Promise<void> {
  await globalForRedis.redis?.quit();
  globalForRedis.redis = undefined;
}

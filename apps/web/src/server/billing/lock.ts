import "server-only";
import { randomUUID } from "node:crypto";
import { AppError } from "../errors";
import { getRedis } from "../redis";

const UNLOCK = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `work` while holding a lock for this user, so "check the allowance, then create the job"
 * cannot happen twice at once and spend the same allowance twice. The lock expires by itself if the
 * process dies. It lives in Redis, not PostgreSQL, so waiting for it holds no database connection.
 */
export async function withUserLock<T>(userId: string, work: () => Promise<T>): Promise<T> {
  const redis = getRedis();
  const key = `lock:billing:${userId}`;
  const token = randomUUID();
  const deadline = Date.now() + 10_000;
  while ((await redis.set(key, token, "PX", 30_000, "NX")) !== "OK") {
    if (Date.now() > deadline) {
      throw new AppError(
        "conflict",
        "Another request on your account is still running. Try again in a moment.",
        409,
      );
    }
    await sleep(40 + Math.random() * 60);
  }
  try {
    return await work();
  } finally {
    await redis.eval(UNLOCK, 1, key, token).catch((error: unknown) => {
      console.error("[billing] Could not release the lock (it will expire):", error);
    });
  }
}

import "server-only";
import { healthReportSchema, type CheckStatus, type HealthReport } from "@clipping/shared";
import { getDb } from "./db";
import { getEnv } from "./env";
import { readHeartbeats } from "./heartbeats";
import { getRedis } from "./redis";
import { checkBucket } from "./storage";

const TIMEOUT_MS = 3000;

async function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${TIMEOUT_MS}ms`)), TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function check(name: string, probe: () => Promise<unknown>): Promise<CheckStatus> {
  try {
    await withTimeout(probe());
    return "up";
  } catch (error) {
    // Details go to the server log only; the public report says up or down.
    console.error(`[health] ${name} check failed:`, error instanceof Error ? error.message : error);
    return "down";
  }
}

/** Over HTTP when PROCESSOR_URL is set; otherwise by the heartbeats in Redis. */
async function probeProcessor(): Promise<void> {
  const url = getEnv().PROCESSOR_URL;
  if (!url) {
    const beats = await readHeartbeats();
    if (!beats.some((beat) => beat.workerRunning)) throw new Error("No processor heartbeat");
    return;
  }
  const response = await fetch(new URL("/health/ready", url), {
    cache: "no-store",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Processor responded ${response.status}`);
  const report = healthReportSchema.parse(await response.json());
  if (report.status !== "ok") throw new Error("Processor is not ready");
}

async function checkAuth(): Promise<CheckStatus> {
  const { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } = getEnv();
  if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY) return "not_configured";

  return check("auth", async () => {
    const response = await fetch(new URL("/auth/v1/health", SUPABASE_URL), {
      cache: "no-store",
      headers: { apikey: SUPABASE_PUBLISHABLE_KEY },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Supabase Auth responded ${response.status}`);
  });
}

/**
 * The web app is ready when it can reach its database and Redis. Storage, the processor
 * and auth are reported but do not gate readiness: pages still work without them, and
 * restarting the web app would not repair any of them.
 */
export async function getReadiness(): Promise<HealthReport> {
  const [database, redis, storage, processor, auth] = await Promise.all([
    check("database", () => getDb().$queryRaw`SELECT 1`),
    check("redis", () => getRedis().ping()),
    check("storage", checkBucket),
    check("processor", probeProcessor),
    checkAuth(),
  ]);

  return {
    service: "web",
    status: database === "up" && redis === "up" ? "ok" : "unavailable",
    checks: { database, redis, storage, processor, auth },
  };
}

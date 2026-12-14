import "server-only";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { getEnv } from "./env";

/** Pool limits come from the environment so each deployment can match its database's limit. */
export function poolConfig(env = getEnv()) {
  return {
    connectionString: env.DATABASE_URL,
    max: env.DATABASE_POOL_MAX,
    idleTimeoutMillis: env.DATABASE_POOL_IDLE_MS,
    connectionTimeoutMillis: 5000,
    ...(env.DATABASE_STATEMENT_TIMEOUT_MS > 0
      ? { statement_timeout: env.DATABASE_STATEMENT_TIMEOUT_MS }
      : {}),
  };
}

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

/** One client per process; reused across hot reloads in development. */
export function getDb(): PrismaClient {
  globalForPrisma.prisma ??= new PrismaClient({
    adapter: new PrismaPg(poolConfig()),
  });
  return globalForPrisma.prisma;
}

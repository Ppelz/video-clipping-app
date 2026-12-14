import { getEnv } from "./env";
import { productionIssues } from "./production-checks";

let cached: string | null | undefined;

/**
 * Why this deployment cannot serve requests, or null when it can: an invalid or missing setting,
 * or (with APP_ENV=production) a failed production safety check. Names and reasons only, never
 * values. Computed once per process.
 *
 * A container refuses to start in this state (see instrumentation-server.ts). A serverless host
 * cannot show why a process exited, so there the pages answer 503 with this text instead.
 */
export function configProblem(source: Record<string, string | undefined> = process.env) {
  if (cached !== undefined) return cached;
  try {
    const env = getEnv();
    const errors =
      env.APP_ENV === "production"
        ? productionIssues(env, source).filter((issue) => issue.level === "error")
        : [];
    cached =
      errors.length === 0
        ? null
        : `Configuration errors (APP_ENV=production):\n${errors.map((e) => `  - ${e.message}`).join("\n")}`;
  } catch (error) {
    cached = error instanceof Error ? error.message : String(error);
  }
  return cached;
}

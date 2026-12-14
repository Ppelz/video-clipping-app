import { getEnv } from "@/server/env";
import { reportError } from "@/server/error-reporting";
import { installConsoleLogging } from "@/server/log";
import { startMaintenance } from "@/server/maintenance";
import { productionIssues } from "@/server/production-checks";

/** Node-only startup: validate configuration, set up logging, start background work. */
export async function startServer(): Promise<void> {
  let env;
  try {
    env = getEnv();
  } catch (error) {
    // Refuse to run with invalid configuration. Names and reasons only, never values.
    console.error(error instanceof Error ? error.message : error);
    // Vercel shows an exited process as a blank 500, so there the pages say what is wrong instead
    // (proxy.ts). Anywhere else, refuse to run.
    if (process.env.VERCEL) return;
    process.exit(1);
  }

  // In development Next.js owns the console, so only production output is reshaped.
  if (process.env.NODE_ENV === "production") installConsoleLogging();

  if (env.APP_ENV === "production") {
    const issues = productionIssues(env, process.env);
    for (const issue of issues) {
      (issue.level === "error" ? console.error : console.warn)(`[config] ${issue.message}`);
    }
    if (issues.some((issue) => issue.level === "error")) {
      console.error("[config] Refusing to start with the errors above (APP_ENV=production).");
      if (process.env.VERCEL) return;
      process.exit(1);
    }
  }

  process.on("unhandledRejection", (reason) => {
    console.error("[process] Unhandled promise rejection:", reason);
  });
  process.on("uncaughtException", (error) => {
    console.error("[process] Uncaught exception:", error);
    // The process state is unknown after this: give the report a moment, then let the host restart us.
    void reportError("Uncaught exception", error).finally(() => process.exit(1));
  });

  startMaintenance();
}

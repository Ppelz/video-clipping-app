/** Runs once when the server starts. */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startServer } = await import("./instrumentation-server");
    await startServer();
  }
}

/** Next.js calls this for every error thrown while rendering or handling a request. */
export async function onRequestError(
  error: unknown,
  request: { path: string; method: string },
  context: { routePath: string; routeType: string },
) {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { reportError } = await import("./server/error-reporting");
  const { log } = await import("./server/log");
  // Path without its query string: query strings can carry tokens.
  const path = request.path.split("?")[0];
  // Logged here, reported once below with the route as a tag (not again by the logger).
  log.error(`[request] ${request.method} ${path} failed`, error, undefined, { report: false });
  await reportError(`${request.method} ${context.routePath} failed`, error, {
    route: context.routePath,
    type: context.routeType,
  });
}

import "server-only";
import { format } from "node:util";
import { reportError } from "./error-reporting";

/**
 * Production logging. `installConsoleLogging` makes the console calls already used across the
 * server write one JSON object per line when LOG_FORMAT=json, filters by LOG_LEVEL and forwards
 * errors to the error reporter. New code can call `log` directly to add fields.
 */

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function configuredLevel(): Level {
  const value = process.env.LOG_LEVEL?.toLowerCase();
  if (value === "warning") return "warn";
  return value === "debug" || value === "warn" || value === "error" ? value : "info";
}

const jsonLogs = () => process.env.LOG_FORMAT === "json";

function errorFields(error: Error) {
  return { name: error.name, message: error.message, stack: error.stack };
}

export function formatEntry(
  level: Level,
  args: unknown[],
  fields: Record<string, unknown> = {},
  now = new Date(),
): string {
  const error = args.find((arg): arg is Error => arg instanceof Error);
  const text = args.filter((arg) => !(arg instanceof Error));
  let message = text.length > 0 ? format(...(text as [unknown, ...unknown[]])) : (error?.message ?? "");
  // "[billing] Webhook failed" becomes component "billing" and message "Webhook failed".
  let component: string | undefined;
  const tag = /^\[([\w/ .-]+)\]\s*(.*)$/s.exec(message);
  if (tag) {
    component = tag[1];
    message = tag[2] || error?.message || "";
  }
  return JSON.stringify({
    time: now.toISOString(),
    level,
    service: "web",
    ...(component ? { component } : {}),
    message,
    ...fields,
    ...(error ? { error: errorFields(error) } : {}),
  });
}

function emit(
  level: Level,
  args: unknown[],
  fields?: Record<string, unknown>,
  report = true,
) {
  if (ORDER[level] < ORDER[configuredLevel()]) return;
  const stream = level === "error" || level === "warn" ? process.stderr : process.stdout;
  if (jsonLogs()) {
    stream.write(formatEntry(level, args, fields) + "\n");
  } else {
    stream.write(
      format(...(args as [unknown, ...unknown[]])) +
        (fields ? ` ${JSON.stringify(fields)}` : "") +
        "\n",
    );
  }
  if (level === "error" && report) {
    const error = args.find((arg): arg is Error => arg instanceof Error);
    const text = args.filter((arg) => !(arg instanceof Error));
    const message = text.length ? format(...(text as [unknown, ...unknown[]])) : "";
    void reportError(message || error?.message || "Unknown error", error);
  }
}

export const log = {
  debug: (message: string, fields?: Record<string, unknown>) => emit("debug", [message], fields),
  info: (message: string, fields?: Record<string, unknown>) => emit("info", [message], fields),
  warn: (message: string, fields?: Record<string, unknown>) => emit("warn", [message], fields),
  /** Pass `{ report: false }` when the caller reports the error itself, with more context. */
  error: (
    message: string,
    error?: unknown,
    fields?: Record<string, unknown>,
    options: { report?: boolean } = {},
  ) => emit("error", error === undefined ? [message] : [message, error], fields, options.report),
};

const globalForLog = globalThis as unknown as { consolePatched?: boolean };

/** Idempotent. Call once at startup. */
export function installConsoleLogging(): void {
  if (globalForLog.consolePatched) return;
  globalForLog.consolePatched = true;
  console.debug = (...args: unknown[]) => emit("debug", args);
  console.log = (...args: unknown[]) => emit("info", args);
  console.info = (...args: unknown[]) => emit("info", args);
  console.warn = (...args: unknown[]) => emit("warn", args);
  console.error = (...args: unknown[]) => emit("error", args);
}

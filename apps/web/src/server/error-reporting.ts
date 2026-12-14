import "server-only";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";

/**
 * Sends unexpected errors to a Sentry-compatible service (Sentry, GlitchTip, Bugsink) using the
 * documented envelope protocol, so no SDK is needed. It sends the error type, a redacted message
 * and the stack. Never request bodies, headers, cookies or user data. Best effort: it never
 * throws and never waits on the network inside a request.
 */

const SEND_TIMEOUT_MS = 3000;
const DUPLICATE_WINDOW_MS = 60_000;
const MAX_PER_MINUTE = 30;

export interface ParsedDsn {
  endpoint: string;
  publicKey: string;
}

export function parseDsn(dsn: string): ParsedDsn {
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    throw new Error("The error reporting DSN must look like https://<key>@<host>/<project>");
  }
  const segments = url.pathname.split("/").filter(Boolean);
  if (!/^https?:$/.test(url.protocol) || !url.username || segments.length === 0) {
    throw new Error("The error reporting DSN must look like https://<key>@<host>/<project>");
  }
  const project = segments[segments.length - 1];
  const prefix = segments.slice(0, -1).join("/");
  const base = `${url.protocol}//${url.host}${prefix ? `/${prefix}` : ""}`;
  return { endpoint: `${base}/api/${project}/envelope/`, publicKey: decodeURIComponent(url.username) };
}

/** Strips what commonly carries secrets: URL query strings, URL credentials, auth headers. */
export function redact(text: string): string {
  return text
    .replace(/(:\/\/)[^/\s:@]+:[^/\s@]+@/g, "$1[redacted]@")
    .replace(/\?[^\s'")>]+/g, "?[redacted]")
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .slice(0, 2000);
}

interface Frame {
  filename: string;
  function: string;
  lineno?: number;
}

/** Reads V8 stack lines such as "    at fn (file:12:3)" and "    at file:12:3". */
export function parseStack(stack: string | undefined): Frame[] {
  if (!stack) return [];
  const frames: Frame[] = [];
  for (const line of stack.split("\n")) {
    const match = /^\s*at (?:(.+?) \()?(.+?):(\d+):\d+\)?$/.exec(line);
    if (match) {
      frames.push({
        function: match[1] ?? "<anonymous>",
        filename: redact(match[2] ?? ""),
        lineno: Number(match[3]),
      });
    }
  }
  // Sentry expects the oldest call first.
  return frames.reverse();
}

export interface ReporterOptions {
  dsn: string;
  environment: string;
  release?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class ErrorReporter {
  private readonly dsn: ParsedDsn;
  private readonly recent = new Map<string, number>();
  private sent: number[] = [];
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly options: ReporterOptions) {
    this.dsn = parseDsn(options.dsn);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private allowed(fingerprint: string): boolean {
    const now = this.now();
    for (const [key, at] of this.recent) if (now - at >= DUPLICATE_WINDOW_MS) this.recent.delete(key);
    this.sent = this.sent.filter((at) => now - at < 60_000);
    if (this.recent.has(fingerprint) || this.sent.length >= MAX_PER_MINUTE) return false;
    this.recent.set(fingerprint, now);
    this.sent.push(now);
    return true;
  }

  buildEvent(message: string, error?: unknown, tags: Record<string, string> = {}) {
    const real = error instanceof Error ? error : undefined;
    return {
      event_id: randomUUID().replaceAll("-", ""),
      timestamp: new Date(this.now()).toISOString(),
      platform: "node",
      level: "error",
      server_name: hostname(),
      environment: this.options.environment,
      ...(this.options.release ? { release: this.options.release } : {}),
      tags: { service: "web", ...tags },
      message: redact(message),
      ...(real
        ? {
            exception: {
              values: [
                {
                  type: real.name,
                  value: redact(real.message),
                  stacktrace: { frames: parseStack(real.stack) },
                },
              ],
            },
          }
        : {}),
    };
  }

  /** Queues a report. The returned promise resolves when it was sent or given up on. */
  capture(message: string, error?: unknown, tags?: Record<string, string>): Promise<void> {
    try {
      const fingerprint = `${error instanceof Error ? error.name : ""}|${message.slice(0, 80)}`;
      if (!this.allowed(fingerprint)) return Promise.resolve();
      const task = this.send(this.buildEvent(message, error, tags)).finally(() =>
        this.pending.delete(task),
      );
      this.pending.add(task);
      return task;
    } catch {
      return Promise.resolve();
    }
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }

  private async send(event: ReturnType<ErrorReporter["buildEvent"]>): Promise<void> {
    const body = [
      JSON.stringify({ event_id: event.event_id, sent_at: new Date(this.now()).toISOString() }),
      JSON.stringify({ type: "event" }),
      JSON.stringify(event),
    ].join("\n");
    try {
      const response = await (this.options.fetchImpl ?? fetch)(this.dsn.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-sentry-envelope",
          "X-Sentry-Auth": `Sentry sentry_version=7, sentry_client=clipping-web/1, sentry_key=${this.dsn.publicKey}`,
        },
        body,
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!response.ok) process.stderr.write(`[error-reporting] service answered ${response.status}\n`);
    } catch (error) {
      process.stderr.write(
        `[error-reporting] report not delivered: ${error instanceof Error ? error.name : "error"}\n`,
      );
    }
  }
}

const globalForReporter = globalThis as unknown as { errorReporter?: ErrorReporter | null };

/** One reporter per process, created from the environment. Null when no DSN is set. */
export function getErrorReporter(): ErrorReporter | null {
  if (globalForReporter.errorReporter !== undefined) return globalForReporter.errorReporter;
  const dsn = process.env.ERROR_REPORTING_DSN?.trim();
  let reporter: ErrorReporter | null = null;
  if (dsn) {
    try {
      reporter = new ErrorReporter({
        dsn,
        environment: process.env.ERROR_REPORTING_ENVIRONMENT || "production",
        release: process.env.APP_RELEASE || process.env.VERCEL_GIT_COMMIT_SHA || undefined,
      });
    } catch (error) {
      process.stderr.write(`[error-reporting] disabled: ${(error as Error).message}\n`);
    }
  }
  globalForReporter.errorReporter = reporter;
  return reporter;
}

export function reportError(message: string, error?: unknown, tags?: Record<string, string>) {
  return getErrorReporter()?.capture(message, error, tags) ?? Promise.resolve();
}

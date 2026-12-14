import type { ApiErrorCode } from "@clipping/shared";

/** An expected failure whose message is safe to show to the user. */
export class AppError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    message: string,
    readonly status: number,
    /** For 429: how long to wait, sent as the Retry-After header. */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

export const notFound = () => new AppError("not_found", "That project was not found.", 404);

import "server-only";
import type { ApiErrorBody, ApiErrorCode, CurrentUser } from "@clipping/shared";
import { NextResponse } from "next/server";
import { getAuthState } from "./auth/session";
import { AppError } from "./errors";
import { RULES, enforceRate, type RateRule } from "./rate-limit";
import { ensureUserProfile } from "./users";

export function apiError(
  code: ApiErrorCode,
  message: string,
  status: number,
  retryAfterSeconds?: number,
) {
  return NextResponse.json<ApiErrorBody>(
    { error: { code, message } },
    {
      status,
      ...(retryAfterSeconds ? { headers: { "Retry-After": String(retryAfterSeconds) } } : {}),
    },
  );
}

export async function readJson(request: Request): Promise<unknown> {
  return request.json().catch(() => {
    throw new AppError("invalid_request", "Send a JSON body.", 400);
  });
}

/** Rejects state-changing requests sent by another site using the visitor's cookies. */
function isSameOrigin(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = request.headers.get("origin");
  return !origin || new URL(origin).host === request.headers.get("host");
}

/** Which limit applies: reads are cheap, starting work and payments are not. */
function ruleFor(request: Request): RateRule {
  if (["GET", "HEAD"].includes(request.method)) return RULES.read;
  const { pathname } = new URL(request.url);
  if (pathname === "/api/projects" || pathname === "/api/imports") return RULES.ingest;
  if (pathname.endsWith("/upload/parts")) return RULES.uploadParts;
  if (pathname.startsWith("/api/billing/")) return RULES.billing;
  if (/\/(analysis|renders|exports)(\/[^/]+\/retry)?$/.test(pathname)) return RULES.jobs;
  return RULES.write;
}

/** Authentication, CSRF protection and error mapping for user API routes. */
export async function withUser(
  request: Request,
  handler: (user: CurrentUser) => Promise<Response>,
  options: { rule?: RateRule } = {},
): Promise<Response> {
  try {
    if (!["GET", "HEAD"].includes(request.method) && !isSameOrigin(request)) {
      return apiError("forbidden", "Cross-site requests are not allowed.", 403);
    }
    const state = await getAuthState();
    if (state.status === "not_configured") {
      return apiError("auth_not_configured", "Authentication is not configured.", 503);
    }
    if (state.status === "anonymous") return apiError("unauthorized", "Sign in to continue.", 401);
    if (state.status === "not_allowed") {
      return apiError("forbidden", "This installation is private.", 403);
    }
    if (state.status === "unverified") {
      return apiError("forbidden", "Confirm your email address to continue.", 403);
    }
    // After sign-in so the limit is per person, and before any work is done for them.
    await enforceRate(options.rule ?? ruleFor(request), state.user.id);
    await ensureUserProfile(state.user);
    return await handler(state.user);
  } catch (error) {
    if (error instanceof AppError) {
      return apiError(error.code, error.message, error.status, error.retryAfterSeconds);
    }
    console.error("[api]", error);
    return apiError("internal_error", "Something went wrong.", 500);
  }
}

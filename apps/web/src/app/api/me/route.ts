import { NextResponse } from "next/server";
import { apiError } from "@/server/api";
import { getAuthState } from "@/server/auth/session";

export async function GET() {
  try {
    const state = await getAuthState();
    if (state.status === "not_configured") {
      return apiError("auth_not_configured", "Authentication is not configured.", 503);
    }
    if (state.status === "anonymous") {
      return apiError("unauthorized", "Sign in to continue.", 401);
    }
    if (state.status === "not_allowed") {
      return apiError("forbidden", "This installation is private.", 403);
    }
    if (state.status === "unverified") {
      return apiError("forbidden", "Confirm your email address to continue.", 403);
    }
    return NextResponse.json(state.user, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    console.error("[api/me]", error);
    return apiError("internal_error", "Something went wrong.", 500);
  }
}

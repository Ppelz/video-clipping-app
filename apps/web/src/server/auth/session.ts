import "server-only";
import type { CurrentUser } from "@clipping/shared";
import { redirect } from "next/navigation";
import { cache } from "react";
import { getEnv } from "../env";
import { parseAllowList } from "./allow-list";
import { toAuthState, type AuthState } from "./state";
import { createSupabaseServerClient } from "./supabase";

/** Verifies the session with Supabase. Memoised for the duration of one request. */
export const getAuthState = cache(async (): Promise<AuthState> => {
  const supabase = await createSupabaseServerClient();
  if (!supabase) return { status: "not_configured" };

  const { data, error } = await supabase.auth.getUser();
  return toAuthState({ user: data.user, error }, parseAllowList(getEnv().ALLOWED_EMAILS));
});

/** Call from every protected page and action; proxy.ts alone is not a security boundary. */
export async function requireUser(): Promise<CurrentUser> {
  const state = await getAuthState();
  if (state.status === "not_allowed") redirect("/login?error=not_allowed");
  if (state.status === "unverified") redirect("/verify-email");
  if (state.status !== "authenticated") redirect("/login");
  return state.user;
}

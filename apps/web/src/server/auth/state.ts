import type { CurrentUser } from "@clipping/shared";
import { isEmailAllowed } from "./allow-list";
import { isAuthRetryableFetchError, type AuthError, type User } from "@supabase/supabase-js";

export type AuthState =
  | { status: "not_configured" }
  | { status: "anonymous" }
  /** Signed in with a valid account that this installation's allow-list does not include. */
  | { status: "not_allowed" }
  | { status: "unverified"; user: CurrentUser }
  | { status: "authenticated"; user: CurrentUser };

/**
 * Maps a Supabase `getUser` result to application state. An unreachable or failing
 * auth service throws, so an outage is never presented as "you are signed out".
 */
export function toAuthState(
  result: { user: User | null; error: AuthError | null },
  allowList: readonly string[] = [],
): AuthState {
  const { user, error } = result;
  if (error && (isAuthRetryableFetchError(error) || (error.status ?? 0) >= 500)) {
    throw new Error(`Authentication service unavailable: ${error.message}`);
  }
  if (error || !user?.email) return { status: "anonymous" };
  if (!isEmailAllowed(user.email, allowList)) return { status: "not_allowed" };
  const current = { id: user.id, email: user.email };
  // Supabase sets this for confirmed emails, OAuth sign-ins and when confirmation is off.
  const verified = Boolean(user.email_confirmed_at ?? user.confirmed_at);
  return { status: verified ? "authenticated" : "unverified", user: current };
}

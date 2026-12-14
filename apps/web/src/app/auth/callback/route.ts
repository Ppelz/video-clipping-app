import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isEmailAllowed, parseAllowList } from "@/server/auth/allow-list";
import { safeRedirectPath } from "@/server/auth/redirect";
import { createSupabaseServerClient } from "@/server/auth/supabase";
import { getEnv } from "@/server/env";
import { RULES, limitPublic } from "@/server/rate-limit";

const querySchema = z.object({
  code: z.string().min(1).max(2048),
  next: z.string().max(2048).optional(),
});

/** Completes email-confirmation sign-in by exchanging the code for a session. */
export async function GET(request: NextRequest) {
  const redirectTo = (path: string) => NextResponse.redirect(new URL(path, getEnv().APP_URL));
  const limited = await limitPublic(request, RULES.authReturn);
  if (limited) return limited;

  const query = querySchema.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  const supabase = await createSupabaseServerClient();
  if (!query.success || !supabase) return redirectTo("/login?error=callback");

  const { data, error } = await supabase.auth.exchangeCodeForSession(query.data.code);
  if (error) {
    console.error("[auth] Code exchange failed:", error.message);
    return redirectTo("/login?error=callback");
  }
  // Google and email links can sign in an address this installation does not allow.
  if (!isEmailAllowed(data.user?.email ?? "", parseAllowList(getEnv().ALLOWED_EMAILS))) {
    await supabase.auth.signOut();
    return redirectTo("/login?error=not_allowed");
  }
  return redirectTo(safeRedirectPath(query.data.next));
}

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { isEmailAllowed, parseAllowList } from "@/server/auth/allow-list";
import { safeRedirectPath } from "@/server/auth/redirect";
import { createSupabaseServerClient } from "@/server/auth/supabase";
import { getEnv } from "@/server/env";
import { RULES, limitPublic } from "@/server/rate-limit";

const querySchema = z.object({
  token_hash: z.string().min(1).max(2048),
  type: z.enum(["signup", "email", "recovery", "email_change"]),
  next: z.string().max(2048).optional(),
});

/**
 * Verifies an emailed token. Unlike /auth/callback this works when the link is opened in a
 * different browser, but needs the Supabase email templates to point here (see README).
 */
export async function GET(request: NextRequest) {
  const redirectTo = (path: string) => NextResponse.redirect(new URL(path, getEnv().APP_URL));
  const limited = await limitPublic(request, RULES.authReturn);
  if (limited) return limited;

  const query = querySchema.safeParse(Object.fromEntries(request.nextUrl.searchParams));
  const supabase = await createSupabaseServerClient();
  if (!query.success || !supabase) return redirectTo("/login?error=callback");

  const { token_hash, type, next } = query.data;
  const { data, error } = await supabase.auth.verifyOtp({ token_hash, type });
  if (error) {
    console.error("[auth] Email verification failed:", error.message);
    return redirectTo("/login?error=callback");
  }
  if (!isEmailAllowed(data.user?.email ?? "", parseAllowList(getEnv().ALLOWED_EMAILS))) {
    await supabase.auth.signOut();
    return redirectTo("/login?error=not_allowed");
  }
  return redirectTo(type === "recovery" ? "/reset-password" : safeRedirectPath(next));
}

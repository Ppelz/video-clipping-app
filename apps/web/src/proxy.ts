import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { getSupabaseConfig } from "@/server/auth/config";
import { configProblem } from "@/server/config-gate";
import { buildCsp, hstsHeader, makeNonce } from "@/server/csp";

/**
 * Refreshes the Supabase session cookie and redirects signed-out visitors away from
 * the dashboard. Pages and API routes still verify the user themselves.
 */
export async function proxy(request: NextRequest) {
  try {
    // A deployment with a missing or unsafe setting cannot work. Say which one, in the response and
    // the logs, instead of failing every request with an opaque server error.
    const problem = configProblem();
    if (problem) return unavailable(problem);
    return await handle(request);
  } catch (error) {
    console.error(`[proxy] Request failed: ${error instanceof Error ? error.message : error}`);
    return unavailable(null);
  }
}

function unavailable(problem: string | null) {
  if (problem) console.error(`[config] ${problem}`);
  const body = problem
    ? `${problem}\n\nFix these in the Vercel project's environment variables and redeploy.\n`
    : "The service is temporarily unavailable. The details are in the server logs.\n";
  return new NextResponse(body, {
    status: 503,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

async function handle(request: NextRequest) {
  const isProtected = request.nextUrl.pathname.startsWith("/dashboard");
  const config = getSupabaseConfig();
  // Next.js reads the policy from the request to put the nonce on its own scripts.
  const nonce = makeNonce();
  const csp = buildCsp(nonce);
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("content-security-policy", csp);
  requestHeaders.set("x-nonce", nonce);
  const hsts = hstsHeader();
  const next = () => NextResponse.next({ request: { headers: requestHeaders } });
  const secure = <T extends NextResponse>(res: T): T => {
    res.headers.set("Content-Security-Policy", csp);
    if (hsts) res.headers.set("Strict-Transport-Security", hsts);
    return res;
  };
  let response = next();

  const toLogin = () => {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    url.searchParams.set("next", `${request.nextUrl.pathname}${request.nextUrl.search}`);
    const redirect = NextResponse.redirect(url);
    for (const cookie of response.cookies.getAll()) redirect.cookies.set(cookie);
    return redirect;
  };

  if (!config) return secure(isProtected ? toLogin() : response);

  const supabase = createServerClient(config.url, config.key, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (cookiesToSet, headers) => {
        for (const { name, value } of cookiesToSet) request.cookies.set(name, value);
        response = next();
        for (const { name, value, options } of cookiesToSet) {
          response.cookies.set(name, value, options);
        }
        for (const [key, value] of Object.entries(headers ?? {})) response.headers.set(key, value);
      },
    },
  });

  const { data, error } = await supabase.auth.getUser();
  // Let the page handle an auth outage (error boundary) instead of redirecting.
  if (error && (error.status ?? 0) >= 500) {
    console.error("[proxy] Supabase unavailable:", error.message);
    return secure(response);
  }
  return secure(isProtected && !data.user ? toLogin() : response);
}

// Every page, so each gets a policy. Not API routes (they return JSON, and the sign-in check here
// would run on every call), not static files. Video bytes never pass through this app: browsers
// talk to storage with signed URLs.
export const config = {
  matcher: ["/((?!api/|auth/|_next/static|_next/image|favicon.ico|.*\\..*).*)", "/api/me"],
};

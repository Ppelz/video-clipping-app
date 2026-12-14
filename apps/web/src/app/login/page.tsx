import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AuthForm } from "@/components/auth/auth-form";
import { authConfigured, AuthPage } from "@/components/auth/auth-page";
import { Alert } from "@/components/ui/alert";
import { safeRedirectPath } from "@/server/auth/redirect";
import { getAuthState } from "@/server/auth/session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Sign in" };

const errors: Record<string, string> = {
  callback: "That sign-in link could not be used. It may have expired.",
  not_allowed: "This installation is private. That account is not on its list.",
  google: "Google sign-in could not be started. Try again or use your email.",
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; next?: string }>;
}) {
  const [state, { error, next: wanted }] = await Promise.all([getAuthState(), searchParams]);
  const next = safeRedirectPath(typeof wanted === "string" ? wanted : null);
  if (state.status === "authenticated") redirect(next);
  if (state.status === "unverified") redirect("/verify-email");
  const message = typeof error === "string" ? errors[error] : undefined;

  return (
    <AuthPage
      title="Sign in"
      description="Pick up your projects where you left them."
      google
      next={next}
      footer={
        <>
          New here?{" "}
          <Link href="/signup" className="text-foreground underline">
            Create an account
          </Link>
        </>
      }
    >
      {message && <Alert variant="destructive">{message}</Alert>}
      <AuthForm mode="sign-in" disabled={!authConfigured()} next={next} />
    </AuthPage>
  );
}

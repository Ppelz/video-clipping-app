import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AuthForm } from "@/components/auth/auth-form";
import { authConfigured, AuthPage } from "@/components/auth/auth-page";
import { Button } from "@/components/ui/button";
import { signOut } from "@/server/auth/actions";
import { getAuthState } from "@/server/auth/session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Confirm your email" };

export default async function VerifyEmailPage() {
  const state = await getAuthState();
  if (state.status === "authenticated") redirect("/dashboard");
  const email = state.status === "unverified" ? state.user.email : "";

  return (
    <AuthPage
      title="Confirm your email"
      description="Open the link we emailed you. If it hasn't arrived or has expired, request another."
      footer={
        state.status !== "unverified" && (
          <Link href="/login" className="text-foreground underline">
            Back to sign in
          </Link>
        )
      }
    >
      <AuthForm mode="resend" disabled={!authConfigured()} defaultEmail={email} />
      {state.status === "unverified" && (
        <form action={signOut}>
          <Button type="submit" variant="ghost" size="sm">
            Sign out
          </Button>
        </form>
      )}
    </AuthPage>
  );
}

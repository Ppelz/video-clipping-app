import type { Metadata } from "next";
import Link from "next/link";
import { AuthForm } from "@/components/auth/auth-form";
import { AuthPage } from "@/components/auth/auth-page";
import { getAuthState } from "@/server/auth/session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Set a new password" };

export default async function ResetPasswordPage() {
  const signedIn = (await getAuthState()).status === "authenticated";
  return (
    <AuthPage
      title="Set a new password"
      description={
        signedIn
          ? "Choose a password you don't use elsewhere."
          : "This page needs a valid reset link."
      }
      footer={
        signedIn ? (
          <Link href="/dashboard" className="text-foreground underline">
            Go to dashboard
          </Link>
        ) : (
          <Link href="/forgot-password" className="text-foreground underline">
            Send a new link
          </Link>
        )
      }
    >
      {signedIn && <AuthForm mode="reset" />}
    </AuthPage>
  );
}

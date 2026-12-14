import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { AuthForm } from "@/components/auth/auth-form";
import { authConfigured, AuthPage } from "@/components/auth/auth-page";
import { getAuthState } from "@/server/auth/session";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Create account" };

export default async function SignUpPage() {
  if ((await getAuthState()).status === "authenticated") redirect("/dashboard");
  return (
    <AuthPage
      title="Create your account"
      description="Free while Clipping is in development."
      google
      footer={
        <>
          Already have an account?{" "}
          <Link href="/login" className="text-foreground underline">
            Sign in
          </Link>
        </>
      }
    >
      <AuthForm mode="sign-up" disabled={!authConfigured()} />
    </AuthPage>
  );
}

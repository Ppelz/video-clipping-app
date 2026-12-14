import type { Metadata } from "next";
import Link from "next/link";
import { AuthForm } from "@/components/auth/auth-form";
import { authConfigured, AuthPage } from "@/components/auth/auth-page";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Forgot password" };

export default function ForgotPasswordPage() {
  return (
    <AuthPage
      title="Reset your password"
      description="Enter your email and we'll send a link. Open it in this browser."
      footer={
        <Link href="/login" className="text-foreground underline">
          Back to sign in
        </Link>
      }
    >
      <AuthForm mode="forgot" disabled={!authConfigured()} />
    </AuthPage>
  );
}

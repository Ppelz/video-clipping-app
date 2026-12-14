"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  requestPasswordReset,
  resendVerification,
  signIn,
  signUp,
  updatePassword,
  type AuthFormState,
} from "@/server/auth/actions";

const modes = {
  "sign-in": { action: signIn, submit: "Sign in", fields: ["email", "current-password"] },
  "sign-up": { action: signUp, submit: "Create account", fields: ["email", "new-password"] },
  forgot: { action: requestPasswordReset, submit: "Send reset link", fields: ["email"] },
  reset: { action: updatePassword, submit: "Update password", fields: ["new-password", "confirm"] },
  resend: { action: resendVerification, submit: "Send a new link", fields: ["email"] },
} as const;

export function AuthForm({
  mode,
  disabled,
  next,
  defaultEmail = "",
}: {
  mode: keyof typeof modes;
  disabled?: boolean;
  /** Path to open after signing in. */
  next?: string;
  defaultEmail?: string;
}) {
  const { action, submit, fields } = modes[mode];
  const [state, formAction, pending] = useActionState<AuthFormState, FormData>(action, {});
  // React resets form fields after an action; keep the email so it need not be retyped.
  const [email, setEmail] = useState(defaultEmail);
  const has = (field: string) => (fields as readonly string[]).includes(field);

  return (
    <form action={formAction} className="space-y-4">
      {next && <input type="hidden" name="next" value={next} />}
      <fieldset disabled={disabled || pending} className="space-y-4">
        {has("email") && (
          <div className="space-y-1.5">
            <Label htmlFor="email">Email</Label>
            <Input
              id="email"
              name="email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
        )}
        {(has("current-password") || has("new-password")) && (
          <div className="space-y-1.5">
            <div className="flex justify-between">
              <Label htmlFor="password">{mode === "reset" ? "New password" : "Password"}</Label>
              {mode === "sign-in" && (
                <Link
                  href="/forgot-password"
                  className="text-sm text-muted-foreground hover:text-foreground"
                >
                  Forgot password?
                </Link>
              )}
            </div>
            <Input
              id="password"
              name="password"
              type="password"
              required
              maxLength={72}
              minLength={has("new-password") ? 8 : undefined}
              autoComplete={has("new-password") ? "new-password" : "current-password"}
            />
            {has("new-password") && (
              <p className="text-xs text-muted-foreground">At least 8 characters.</p>
            )}
          </div>
        )}
        {has("confirm") && (
          <div className="space-y-1.5">
            <Label htmlFor="confirm">Repeat new password</Label>
            <Input
              id="confirm"
              name="confirm"
              type="password"
              autoComplete="new-password"
              required
            />
          </div>
        )}
        <Button type="submit" className="w-full">
          {pending ? "Working…" : submit}
        </Button>
      </fieldset>
      <div aria-live="polite">
        {!pending && state.error && <Alert variant="destructive">{state.error}</Alert>}
        {!pending && state.unverified && (
          <Link href="/verify-email" className="mt-2 block text-sm underline">
            Send me a new confirmation link
          </Link>
        )}
        {!pending && state.message && <Alert variant="success">{state.message}</Alert>}
      </div>
    </form>
  );
}

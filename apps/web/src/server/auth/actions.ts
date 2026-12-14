"use server";

import { isAuthRetryableFetchError, type AuthError } from "@supabase/supabase-js";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getEnv } from "../env";
import { isEmailAllowed, parseAllowList } from "./allow-list";
import { safeRedirectPath } from "./redirect";
import { createSupabaseServerClient } from "./supabase";

export interface AuthFormState {
  error?: string;
  message?: string;
  /** Sign-in failed only because the email is not confirmed yet. */
  unverified?: boolean;
}

const email = z.email("Enter a valid email address.").max(320);
const password = z
  .string()
  .min(8, "Use at least 8 characters.")
  .max(72, "Use at most 72 characters.");

const NOT_CONFIGURED: AuthFormState = { error: "Authentication is not configured on this server." };

function describe(error: AuthError): AuthFormState {
  if (isAuthRetryableFetchError(error) || (error.status ?? 0) >= 500) {
    console.error("[auth] Supabase request failed:", error.message);
    return { error: "The sign-in service is unavailable. Try again shortly." };
  }
  return { error: error.message };
}

const callbackUrl = (next = "/dashboard") => {
  const url = new URL("/auth/callback", getEnv().APP_URL);
  url.searchParams.set("next", next);
  return url.toString();
};

const PRIVATE: AuthFormState = { error: "This installation is private. That address is not on its list." };
const allowed = (address: string) => isEmailAllowed(address, parseAllowList(getEnv().ALLOWED_EMAILS));

function parse<T extends z.ZodType>(schema: T, formData: FormData) {
  const result = schema.safeParse(Object.fromEntries(formData));
  return result.success
    ? { data: result.data as z.infer<T> }
    : { failure: { error: result.error.issues[0]?.message ?? "Invalid input." } };
}

/** Where to go after signing in. Only same-origin paths survive. */
const nextPath = (formData: FormData) => {
  const value = formData.get("next");
  return safeRedirectPath(typeof value === "string" ? value : null);
};

export async function signIn(_: AuthFormState, formData: FormData): Promise<AuthFormState> {
  // Existing passwords are not re-validated against today's rules.
  const input = parse(
    z.object({ email, password: z.string().min(1, "Enter your password.").max(72) }),
    formData,
  );
  if (input.failure) return input.failure;
  if (!allowed(input.data.email)) return PRIVATE;
  const supabase = await createSupabaseServerClient();
  if (!supabase) return NOT_CONFIGURED;

  const { error } = await supabase.auth.signInWithPassword(input.data);
  if (error?.code === "email_not_confirmed") {
    return { error: "Confirm your email address before signing in.", unverified: true };
  }
  if (error) return describe(error);
  redirect(nextPath(formData));
}

export async function signUp(_: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const input = parse(z.object({ email, password }), formData);
  if (input.failure) return input.failure;
  // Refused before Supabase is called, so no account is created and no email is sent.
  if (!allowed(input.data.email)) return PRIVATE;
  const supabase = await createSupabaseServerClient();
  if (!supabase) return NOT_CONFIGURED;

  const { data, error } = await supabase.auth.signUp({
    ...input.data,
    options: { emailRedirectTo: callbackUrl() },
  });
  if (error) return describe(error);
  if (!data.session) {
    return { message: "Check your email for a link to confirm your account.", unverified: true };
  }
  redirect("/dashboard");
}

export async function resendVerification(
  _: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const input = parse(z.object({ email }), formData);
  if (input.failure) return input.failure;
  const sameAnswer = {
    message: "If that address is waiting for confirmation, a new link is on its way.",
  };
  if (!allowed(input.data.email)) return sameAnswer;
  const supabase = await createSupabaseServerClient();
  if (!supabase) return NOT_CONFIGURED;

  const { error } = await supabase.auth.resend({
    type: "signup",
    email: input.data.email,
    options: { emailRedirectTo: callbackUrl() },
  });
  if (error) return describe(error);
  // The same answer whether or not the account exists or still needs confirming.
  return { message: "If that address is waiting for confirmation, a new link is on its way." };
}

export async function requestPasswordReset(
  _: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const input = parse(z.object({ email }), formData);
  if (input.failure) return input.failure;
  const sameAnswer = { message: "If an account uses that address, a reset link is on its way." };
  if (!allowed(input.data.email)) return sameAnswer;
  const supabase = await createSupabaseServerClient();
  if (!supabase) return NOT_CONFIGURED;

  const { error } = await supabase.auth.resetPasswordForEmail(input.data.email, {
    redirectTo: callbackUrl("/reset-password"),
  });
  if (error) return describe(error);
  // The same answer whether or not the account exists.
  return { message: "If an account uses that address, a reset link is on its way." };
}

export async function updatePassword(_: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const input = parse(
    z
      .object({ password, confirm: z.string() })
      .refine((v) => v.password === v.confirm, { message: "The passwords don't match." }),
    formData,
  );
  if (input.failure) return input.failure;
  const supabase = await createSupabaseServerClient();
  if (!supabase) return NOT_CONFIGURED;

  // updateUser fails without a session, so this action cannot change anyone else's password.
  const { error } = await supabase.auth.updateUser({ password: input.data.password });
  if (error) return describe(error);
  return { message: "Password updated." };
}

export async function signInWithGoogle(formData: FormData): Promise<void> {
  const supabase = await createSupabaseServerClient();
  if (!supabase || getEnv().AUTH_GOOGLE_ENABLED !== "true") redirect("/login?error=google");

  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo: callbackUrl(nextPath(formData)) },
  });
  if (error || !data.url) {
    console.error("[auth] Google sign-in could not start:", error?.message);
    redirect("/login?error=google");
  }
  redirect(data.url);
}

export async function signOut(): Promise<void> {
  const supabase = await createSupabaseServerClient();
  if (supabase) {
    const { error } = await supabase.auth.signOut();
    // Surfaces through the error boundary rather than pretending the user signed out.
    if (error) throw new Error(`Sign out failed: ${error.message}`);
  }
  redirect("/login");
}

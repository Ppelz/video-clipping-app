import { AuthApiError, AuthRetryableFetchError, type User } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { toAuthState } from "@/server/auth/state";

const user = {
  id: "6f1f6a2e-0d3a-4c0e-9f57-3c1f4f0f6a11",
  email: "a@example.com",
  email_confirmed_at: "2026-12-01T00:00:00Z",
} as User;

describe("toAuthState", () => {
  it("exposes only the id and email of a verified user", () => {
    expect(toAuthState({ user: { ...user, phone: "123" }, error: null })).toEqual({
      status: "authenticated",
      user: { id: user.id, email: user.email },
    });
  });

  it("does not treat an unconfirmed email as authenticated", () => {
    const pending = { ...user, email_confirmed_at: undefined };
    expect(toAuthState({ user: pending, error: null })).toMatchObject({ status: "unverified" });
  });

  it("treats a rejected token as signed out, even if a user object is present", () => {
    const error = new AuthApiError("invalid JWT", 401, "bad_jwt");
    expect(toAuthState({ user, error })).toEqual({ status: "anonymous" });
  });

  it.each([
    new AuthRetryableFetchError("fetch failed", 0),
    new AuthApiError("server error", 500, "unexpected_failure"),
  ])("throws when the auth service is failing (%s)", (error) => {
    expect(() => toAuthState({ user: null, error })).toThrow(/unavailable/);
  });
});

import { describe, expect, it } from "vitest";
import type { User } from "@supabase/supabase-js";
import { isEmailAllowed, parseAllowList } from "@/server/auth/allow-list";
import { toAuthState } from "@/server/auth/state";
import { parseEnv } from "@/server/env";
import { productionIssues } from "@/server/production-checks";

const base = {
  DATABASE_URL: "postgresql://u:p@db.example.com:5432/app?sslmode=require",
  REDIS_URL: "rediss://default:secretpassword@redis.example.com:6379",
  APP_URL: "https://app.example.com",
  S3_ENDPOINT: "https://abc.r2.cloudflarestorage.com",
  S3_BUCKET: "media",
  S3_ACCESS_KEY_ID: "key",
  S3_SECRET_ACCESS_KEY: "secret",
};
const user = (email: string, confirmed = true) =>
  ({ id: "u1", email, email_confirmed_at: confirmed ? "2026-01-01" : null }) as unknown as User;

describe("allow-list", () => {
  it("ignores case, spaces and empty entries", () => {
    expect(parseAllowList(" Me@Example.com, ,you@example.com ")).toEqual([
      "me@example.com",
      "you@example.com",
    ]);
  });

  it("allows everyone when empty, and only listed addresses otherwise", () => {
    expect(isEmailAllowed("anyone@x.com", [])).toBe(true);
    const list = parseAllowList("me@example.com");
    expect(isEmailAllowed("ME@example.com ", list)).toBe(true);
    expect(isEmailAllowed("other@example.com", list)).toBe(false);
    // Neither a prefix, a suffix nor a plus-address of a listed address is the same address.
    for (const email of ["me@example.com.evil.io", "xme@example.com", "me+x@example.com", ""]) {
      expect(isEmailAllowed(email, list)).toBe(false);
    }
  });
});

describe("toAuthState with an allow-list", () => {
  const list = ["me@example.com"];

  it("authenticates a listed, confirmed address", () => {
    expect(toAuthState({ user: user("me@example.com"), error: null }, list).status).toBe(
      "authenticated",
    );
  });

  it("refuses a valid account that is not listed, confirmed or not", () => {
    expect(toAuthState({ user: user("x@example.com"), error: null }, list).status).toBe(
      "not_allowed",
    );
    expect(toAuthState({ user: user("x@example.com", false), error: null }, list).status).toBe(
      "not_allowed",
    );
  });

  it("changes nothing without a list, and still treats no session as anonymous", () => {
    expect(toAuthState({ user: user("x@example.com"), error: null }).status).toBe("authenticated");
    expect(toAuthState({ user: null, error: null }, list).status).toBe("anonymous");
  });
});

describe("personal-installation environment", () => {
  it("defaults to open access and billing on", () => {
    const env = parseEnv(base);
    expect(env.ALLOWED_EMAILS).toBeUndefined();
    expect(env.BILLING_ENABLED).toBe("true");
  });

  it("rejects a malformed allow-list and an unknown billing value", () => {
    expect(() => parseEnv({ ...base, ALLOWED_EMAILS: "me@example.com, oops" })).toThrow(
      /ALLOWED_EMAILS/,
    );
    expect(() => parseEnv({ ...base, BILLING_ENABLED: "maybe" })).toThrow(/BILLING_ENABLED/);
  });

  it("production checks warn about an open installation, and skip Paystack advice when billing is off", () => {
    const messages = (extra: Record<string, string>) =>
      productionIssues(parseEnv({ ...base, ...extra }))
        .map((i) => i.message)
        .join("\n");
    expect(messages({})).toContain("ALLOWED_EMAILS");
    expect(messages({})).toContain("PAYSTACK_SECRET_KEY");
    const personal = messages({ ALLOWED_EMAILS: "me@example.com", BILLING_ENABLED: "false" });
    expect(personal).not.toContain("ALLOWED_EMAILS");
    expect(personal).not.toContain("PAYSTACK");
  });
});

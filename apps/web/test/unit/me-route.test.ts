import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/me/route";
import { getAuthState } from "@/server/auth/session";

vi.mock("@/server/auth/session", () => ({ getAuthState: vi.fn() }));
const authState = vi.mocked(getAuthState);

afterEach(() => vi.restoreAllMocks());

describe("GET /api/me", () => {
  it.each([
    [{ status: "not_configured" } as const, 503, "auth_not_configured"],
    [{ status: "anonymous" } as const, 401, "unauthorized"],
    [
      { status: "unverified", user: { id: "u1", email: "a@example.com" } } as const,
      403,
      "forbidden",
    ],
  ])("rejects %o", async (state, status, code) => {
    authState.mockResolvedValue(state);
    const response = await GET();
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
  });

  it("returns the signed-in user", async () => {
    const user = { id: "u1", email: "a@example.com" };
    authState.mockResolvedValue({ status: "authenticated", user });
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(user);
  });

  it("logs failures and does not leak their details", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    authState.mockRejectedValue(new Error("secret internal detail"));
    const response = await GET();
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("secret internal detail");
    expect(log).toHaveBeenCalled();
  });
});

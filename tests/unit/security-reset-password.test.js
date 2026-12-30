import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  updateSettings: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  updateSettings: mocks.updateSettings,
}));

const { POST } = await import("@/app/api/auth/reset-password/route.js");

describe("reset-password handler auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateSettings.mockResolvedValue({});
  });

  it("returns 401 without dashboard JWT or valid CLI token", async () => {
    const response = await POST({ headers: new Headers(), cookies: { get: () => undefined } });
    expect(response.status).toBe(401);
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });
});
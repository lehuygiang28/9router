import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  updateSettings: vi.fn(),
  requireCliOrDashboardSession: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  updateSettings: mocks.updateSettings,
}));

vi.mock("@/lib/auth/apiRouteAuth", () => ({
  requireCliOrDashboardSession: mocks.requireCliOrDashboardSession,
}));

const { POST } = await import("@/app/api/auth/reset-password/route.js");

describe("reset-password handler auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateSettings.mockResolvedValue({});
  });

  it("returns 401 when handler auth fails", async () => {
    mocks.requireCliOrDashboardSession.mockResolvedValue(
      Response.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const response = await POST({ headers: new Headers() });
    expect(response.status).toBe(401);
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it("resets password when handler auth passes", async () => {
    mocks.requireCliOrDashboardSession.mockResolvedValue(null);
    const response = await POST({ headers: new Headers() });
    expect(response.status).toBe(200);
    expect(mocks.updateSettings).toHaveBeenCalledWith({ password: null });
  });
});
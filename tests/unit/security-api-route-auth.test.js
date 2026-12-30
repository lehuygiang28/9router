import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  hasValidCliToken: vi.fn(),
  verifyDashboardAuthToken: vi.fn(),
  getSettings: vi.fn(),
  isLocalRequest: vi.fn(),
}));

vi.mock("@/lib/auth/cliToken", () => ({
  hasValidCliToken: mocks.hasValidCliToken,
}));

vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardAuthToken: mocks.verifyDashboardAuthToken,
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
}));

vi.mock("@/dashboardGuard", () => ({
  isLocalRequest: mocks.isLocalRequest,
}));

const { requireProtectedDashboardApi, requireCliOrDashboardSession } =
  await import("@/lib/auth/apiRouteAuth.js");

function req({ token, cookie } = {}) {
  const headers = new Headers();
  if (token) headers.set("x-9r-cli-token", token);
  return {
    headers,
    cookies: {
      get: (name) => (name === "auth_token" && cookie ? { value: cookie } : undefined),
    },
  };
}

describe("apiRouteAuth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.hasValidCliToken.mockResolvedValue(false);
    mocks.verifyDashboardAuthToken.mockResolvedValue(false);
    mocks.isLocalRequest.mockReturnValue(false);
    mocks.getSettings.mockResolvedValue({ requireLogin: false });
  });

  it("requireProtectedDashboardApi returns 401 without credentials", async () => {
    const gate = await requireProtectedDashboardApi(req());
    expect(gate?.status).toBe(401);
  });

  it("requireProtectedDashboardApi allows a valid CLI token", async () => {
    mocks.hasValidCliToken.mockResolvedValue(true);
    expect(await requireProtectedDashboardApi(req())).toBeNull();
  });

  it("requireProtectedDashboardApi honors requireLogin=false only for loopback requests", async () => {
    mocks.isLocalRequest.mockReturnValue(true);
    expect(await requireProtectedDashboardApi(req())).toBeNull();
    mocks.isLocalRequest.mockReturnValue(false);
    expect((await requireProtectedDashboardApi(req()))?.status).toBe(401);
  });

  it("requireCliOrDashboardSession rejects open-local dashboard without JWT or CLI", async () => {
    mocks.isLocalRequest.mockReturnValue(true);
    const gate = await requireCliOrDashboardSession(req());
    expect(gate?.status).toBe(401);
  });

  it("requireCliOrDashboardSession allows dashboard JWT", async () => {
    mocks.verifyDashboardAuthToken.mockResolvedValue(true);
    expect(await requireCliOrDashboardSession(req({ cookie: "jwt" }))).toBeNull();
  });
});
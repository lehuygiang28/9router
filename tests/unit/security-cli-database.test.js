import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  exportDb: vi.fn(),
  importDb: vi.fn(),
  getSettings: vi.fn(),
  verifyDashboardPassword: vi.fn(),
  hasValidCliToken: vi.fn(),
  requireProtectedDashboardApi: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  exportDb: mocks.exportDb,
  importDb: mocks.importDb,
  getSettings: mocks.getSettings,
  updateSettings: vi.fn(),
}));

vi.mock("@/lib/network/outboundProxy", () => ({
  applyOutboundProxyEnv: vi.fn(),
}));

vi.mock("@/lib/auth/dashboardSession", () => ({
  verifyDashboardPassword: mocks.verifyDashboardPassword,
}));

vi.mock("@/lib/auth/cliToken", () => ({
  hasValidCliToken: mocks.hasValidCliToken,
}));

vi.mock("@/lib/auth/apiRouteAuth", () => ({
  requireProtectedDashboardApi: mocks.requireProtectedDashboardApi,
}));

const { GET, POST } = await import("@/app/api/settings/database/route.js");

function request(headers = {}) {
  return { headers: new Headers(headers) };
}

describe("settings database CLI auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireProtectedDashboardApi.mockResolvedValue(null);
    mocks.exportDb.mockResolvedValue({ tables: {} });
    mocks.importDb.mockResolvedValue(undefined);
    mocks.getSettings.mockResolvedValue({});
    mocks.verifyDashboardPassword.mockResolvedValue(false);
  });

  it("rejects GET export when CLI header is present but invalid", async () => {
    mocks.hasValidCliToken.mockResolvedValue(false);
    const response = await GET(request({ "x-9r-cli-token": "not-the-real-token" }));
    expect(response.status).toBe(401);
    expect(mocks.exportDb).not.toHaveBeenCalled();
  });

  it("allows GET export when CLI token validates", async () => {
    mocks.hasValidCliToken.mockResolvedValue(true);
    const response = await GET(request({ "x-9r-cli-token": "real" }));
    expect(response.status).toBe(200);
    expect(mocks.exportDb).toHaveBeenCalled();
  });

  it("rejects POST import when CLI header is present but invalid", async () => {
    mocks.hasValidCliToken.mockResolvedValue(false);
    const response = await POST({
      headers: new Headers({ "x-9r-cli-token": "wrong" }),
      json: async () => ({ password: "pw", tables: {} }),
    });
    expect(response.status).toBe(401);
    expect(mocks.importDb).not.toHaveBeenCalled();
  });
});
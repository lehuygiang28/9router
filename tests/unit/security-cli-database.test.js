import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  exportDb: vi.fn(),
  importDb: vi.fn(),
  getSettings: vi.fn(),
  verifyDashboardPassword: vi.fn(),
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
  verifyDashboardAuthToken: vi.fn().mockResolvedValue(false),
}));

const { GET, POST } = await import("@/app/api/settings/database/route.js");

const PEER_TOKEN = "peer-token-fixture";

function request(headers = {}) {
  return {
    headers: new Headers({
      "x-9r-peer-token": PEER_TOKEN,
      "x-9r-real-ip": "203.0.113.1",
      ...headers,
    }),
  };
}

describe("settings database CLI auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;
    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    mocks.exportDb.mockResolvedValue({ tables: {} });
    mocks.importDb.mockResolvedValue(undefined);
    mocks.verifyDashboardPassword.mockResolvedValue(false);
  });

  it("rejects GET export when CLI header is present but invalid", async () => {
    const response = await GET(request({ "x-9r-cli-token": "not-the-real-token" }));
    expect(response.status).toBe(401);
    expect(mocks.exportDb).not.toHaveBeenCalled();
  });

  it("rejects POST import when CLI header is present but invalid", async () => {
    const response = await POST({
      headers: new Headers({ "x-9r-cli-token": "wrong" }),
      json: async () => ({ password: "pw", tables: {} }),
    });
    expect(response.status).toBe(401);
    expect(mocks.importDb).not.toHaveBeenCalled();
  });
});
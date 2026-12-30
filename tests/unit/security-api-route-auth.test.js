import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  getApiKeys: vi.fn(),
  createApiKey: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  updateSettings: mocks.updateSettings,
  getApiKeys: mocks.getApiKeys,
  createApiKey: mocks.createApiKey,
}));

vi.mock("@/lib/network/outboundProxy", () => ({
  applyOutboundProxyEnv: vi.fn(),
}));

vi.mock("@/lib/uiSponsorPromo.js", () => ({
  isUiSponsorPromoEnabled: () => false,
}));

vi.mock("open-sse/services/combo.js", () => ({
  resetComboRotation: vi.fn(),
}));

const settingsRoute = await import("@/app/api/settings/route.js");
const resetRoute = await import("@/app/api/auth/reset-password/route.js");

const PEER_TOKEN = "peer-token-fixture";

function remoteDashboardRequest(extra = {}) {
  return {
    headers: new Headers({
      "x-9r-peer-token": PEER_TOKEN,
      "x-9r-real-ip": "203.0.113.1",
      ...extra,
    }),
    cookies: { get: () => undefined },
  };
}

describe("apiRouteAuth via route handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NINEROUTER_PEER_TOKEN = PEER_TOKEN;
    mocks.getSettings.mockResolvedValue({ requireLogin: false, password: null });
    mocks.updateSettings.mockResolvedValue({});
  });

  it("settings GET returns 401 without session, CLI, or genuine open-local access", async () => {
    const response = await settingsRoute.GET(remoteDashboardRequest());
    expect(response.status).toBe(401);
  });

  it("reset-password rejects open-local dashboard without JWT or CLI", async () => {
    const response = await resetRoute.POST(
      remoteDashboardRequest({ host: "127.0.0.1:20128" }),
    );
    expect(response.status).toBe(401);
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });
});
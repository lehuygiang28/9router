import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  requireProtectedDashboardApi: vi.fn(),
  getSettings: vi.fn(),
  getApiKeys: vi.fn(),
  createApiKey: vi.fn(),
}));

vi.mock("@/lib/auth/apiRouteAuth", () => ({
  requireProtectedDashboardApi: mocks.requireProtectedDashboardApi,
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  getApiKeys: mocks.getApiKeys,
  createApiKey: mocks.createApiKey,
  updateSettings: vi.fn(),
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

vi.mock("@/lib/db/index.js", () => ({
  getApiKeyPeriodUsage: vi.fn(),
}));

vi.mock("@/shared/utils/keyLimits.js", () => ({
  keyLimitStatus: vi.fn(),
  validateKeyLimitInput: vi.fn(() => ({ ok: true, value: {} })),
}));

vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: vi.fn(async () => "machine"),
}));

const settingsRoute = await import("@/app/api/settings/route.js");
const keysRoute = await import("@/app/api/keys/route.js");

describe("handler-level dashboard API auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSettings.mockResolvedValue({ password: null });
    mocks.getApiKeys.mockResolvedValue([]);
    mocks.createApiKey.mockResolvedValue({ key: "k", name: "n", id: "1", machineId: "m" });
  });

  it("/api/settings GET returns middleware-independent 401", async () => {
    mocks.requireProtectedDashboardApi.mockResolvedValue(
      Response.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const response = await settingsRoute.GET({ headers: new Headers() });
    expect(response.status).toBe(401);
    expect(mocks.getSettings).not.toHaveBeenCalled();
  });

  it("/api/keys POST returns middleware-independent 401", async () => {
    mocks.requireProtectedDashboardApi.mockResolvedValue(
      Response.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const response = await keysRoute.POST({
      headers: new Headers(),
      json: async () => ({ name: "x" }),
    });
    expect(response.status).toBe(401);
    expect(mocks.createApiKey).not.toHaveBeenCalled();
  });
});
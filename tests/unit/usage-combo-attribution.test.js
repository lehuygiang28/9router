import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getComboModels: vi.fn(),
  getComboRoute: vi.fn(),
  getModelInfo: vi.fn(),
  getSettings: vi.fn(),
  handleChatCore: vi.fn(),
  handleComboChat: vi.fn(),
  handleFusionChat: vi.fn(),
  getProviderCredentials: vi.fn(),
  checkAndRefreshToken: vi.fn(),
  getKeyAccessContext: vi.fn(),
  enforceKeyAccess: vi.fn(),
  filterAdapterModels: vi.fn(),
  augmentModelsWithCapacityAdapter: vi.fn(),
  saveRequestUsage: vi.fn(),
}));

vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/lib/localDb", () => ({ getSettings: mocks.getSettings }));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: mocks.getModelInfo,
  getComboModels: mocks.getComboModels,
  getComboRoute: mocks.getComboRoute,
}));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(async () => {}),
  extractApiKey: vi.fn(() => "sk-test-key"),
  isValidApiKey: vi.fn(async () => true),
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  handleAntigravityQuotaError: vi.fn(async () => null),
  clearAntigravityStrikes: vi.fn(),
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  updateProviderCredentials: vi.fn(async () => {}),
  checkAndRefreshToken: mocks.checkAndRefreshToken,
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: mocks.getKeyAccessContext,
  enforceKeyAccess: mocks.enforceKeyAccess,
  filterAdapterModels: mocks.filterAdapterModels,
}));
vi.mock("@/sse/services/systemoneRouter.js", () => ({
  resolveSmartChoice: vi.fn(async () => null),
}));
vi.mock("@/lib/pxpipe/loader.js", () => ({ getTransform: vi.fn(async () => null) }));
vi.mock("@/lib/pxpipe/events.js", () => ({ appendPxpipeEvent: vi.fn() }));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));
vi.mock("open-sse/services/combo.js", () => ({
  handleComboChat: mocks.handleComboChat,
  handleFusionChat: mocks.handleFusionChat,
  detectRequiredCapabilities: vi.fn(() => new Set()),
}));
vi.mock("open-sse/services/capacityAdapter.js", () => ({
  augmentModelsWithCapacityAdapter: mocks.augmentModelsWithCapacityAdapter,
  withCapacityAdapterStripping: (fn) => fn,
  getActiveAdapterStrategy: vi.fn(() => "fallback"),
}));
vi.mock("open-sse/utils/bypassHandler.js", () => ({ handleBypassRequest: vi.fn(() => null) }));
vi.mock("@/lib/usageDb.js", () => ({
  saveRequestUsage: mocks.saveRequestUsage,
  appendRequestLog: vi.fn(),
  saveRequestDetail: vi.fn(async () => {}),
}));

import { handleChat } from "@/sse/handlers/chat.js";
import { saveUsageStats } from "open-sse/handlers/chatCore/requestDetail.js";
import { buildOnStreamComplete } from "open-sse/handlers/chatCore/streamingHandler.js";

function makeRequest(model, endpoint = "/v1/chat/completions") {
  return new Request(`http://localhost:20127${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer sk-test-key" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
  });
}

describe("Combo attribution in chat handler and chatCore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSettings.mockResolvedValue({ requireApiKey: false, comboStrategies: {} });
    mocks.getKeyAccessContext.mockResolvedValue(null);
    mocks.enforceKeyAccess.mockResolvedValue(null);
    mocks.filterAdapterModels.mockImplementation(async (_ka, models) => models);
    mocks.augmentModelsWithCapacityAdapter.mockImplementation((models) => models);
    mocks.getProviderCredentials.mockResolvedValue({
      connectionId: "conn-1",
      connectionName: "Test Account",
      accessToken: "tok",
    });
    mocks.checkAndRefreshToken.mockImplementation(async (_p, creds) => creds);
    mocks.handleChatCore.mockResolvedValue({ success: true, response: new Response("ok", { status: 200 }) });
    mocks.saveRequestUsage.mockResolvedValue(undefined);
    mocks.getComboModels.mockResolvedValue(null);
    mocks.getComboRoute.mockResolvedValue(null);
  });

  it("attributes top-level combo name to clientRawRequest.combo", async () => {
    mocks.getComboModels.mockImplementation(async (name) =>
      name === "coding-fast" ? ["openai/gpt-4o"] : null,
    );
    mocks.getComboRoute.mockImplementation(async (name) =>
      name === "coding-fast" ? { models: ["openai/gpt-4o"] } : null,
    );
    mocks.getModelInfo.mockResolvedValue({ provider: "openai", model: "gpt-4o" });
    mocks.handleComboChat.mockImplementation(async ({ body, models, handleSingleModel }) =>
      handleSingleModel(body, models[0]),
    );

    const res = await handleChat(makeRequest("coding-fast"));
    expect(res.status).toBe(200);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
    expect(mocks.handleChatCore.mock.calls[0][0].clientRawRequest.combo).toBe("coding-fast");
  });

  it("preserves outer combo name for nested combos", async () => {
    mocks.getComboModels.mockImplementation(async (name) => {
      if (name === "outer-combo") return ["inner-combo"];
      if (name === "inner-combo") return ["openai/gpt-4o"];
      return null;
    });
    mocks.getComboRoute.mockImplementation(async (name) => {
      if (name === "outer-combo") return { models: ["inner-combo"] };
      if (name === "inner-combo") return { models: ["openai/gpt-4o"] };
      return null;
    });
    mocks.getModelInfo.mockImplementation(async (name) =>
      name === "openai/gpt-4o" ? { provider: "openai", model: "gpt-4o" } : { provider: null, model: name },
    );
    mocks.handleComboChat.mockImplementation(async ({ body, models, handleSingleModel }) =>
      handleSingleModel(body, models[0]),
    );

    const res = await handleChat(makeRequest("outer-combo"));
    expect(res.status).toBe(200);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
    expect(mocks.handleChatCore.mock.calls[0][0].clientRawRequest.combo).toBe("outer-combo");
  });

  it("inherits combo name on both fusion panel and judge calls", async () => {
    mocks.getSettings.mockResolvedValue({
      requireApiKey: false,
      comboStrategies: {
        "fusion-combo": { fallbackStrategy: "fusion", judgeModel: "anthropic/claude-sonnet" },
      },
    });
    mocks.getComboModels.mockImplementation(async (name) =>
      name === "fusion-combo" ? ["openai/gpt-4o"] : null,
    );
    mocks.getComboRoute.mockImplementation(async (name) =>
      name === "fusion-combo" ? { models: ["openai/gpt-4o"] } : null,
    );
    mocks.getModelInfo.mockImplementation(async (m) => {
      const [provider, model] = m.split("/");
      return { provider, model };
    });
    mocks.handleFusionChat.mockImplementation(async ({ body, models, judgeModel, handleSingleModel }) => {
      await handleSingleModel(body, models[0], true);
      return handleSingleModel(body, judgeModel, false);
    });

    const res = await handleChat(makeRequest("fusion-combo"));
    expect(res.status).toBe(200);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(2);
    expect(mocks.handleChatCore.mock.calls[0][0].clientRawRequest.combo).toBe("fusion-combo");
    expect(mocks.handleChatCore.mock.calls[1][0].clientRawRequest.combo).toBe("fusion-combo");
  });

  it("does not set combo on direct model requests", async () => {
    mocks.getComboModels.mockResolvedValue(null);
    mocks.getComboRoute.mockResolvedValue(null);
    mocks.getModelInfo.mockResolvedValue({ provider: "openai", model: "gpt-4o" });

    const res = await handleChat(makeRequest("openai/gpt-4o"));
    expect(res.status).toBe(200);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
    expect(mocks.handleChatCore.mock.calls[0][0].clientRawRequest.combo).toBeUndefined();
  });

  it("does not tag capacity-adapter direct models as combos", async () => {
    mocks.getComboModels.mockResolvedValue(null);
    mocks.getComboRoute.mockResolvedValue(null);
    mocks.augmentModelsWithCapacityAdapter.mockReturnValue(["openai/gpt-4o-mini", "openai/gpt-4o"]);
    mocks.getModelInfo.mockImplementation(async (m) => {
      const [provider, model] = m.split("/");
      return { provider, model };
    });
    mocks.handleComboChat.mockImplementation(async ({ body, models, handleSingleModel }) =>
      handleSingleModel(body, models[1]),
    );

    const res = await handleChat(makeRequest("openai/gpt-4o-mini"));
    expect(res.status).toBe(200);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
    expect(mocks.handleChatCore.mock.calls[0][0].clientRawRequest.combo).toBeUndefined();
  });

  it("passes combo through saveUsageStats and buildOnStreamComplete into saveRequestUsage", () => {
    saveUsageStats({
      provider: "openai",
      model: "gpt-4o",
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      connectionId: "conn-1",
      apiKey: "sk-1",
      endpoint: "/v1/chat/completions",
      combo: "coding-fast",
      silent: true,
    });
    expect(mocks.saveRequestUsage).toHaveBeenCalledWith(
      expect.objectContaining({ combo: "coding-fast", endpoint: "/v1/chat/completions" }),
    );

    mocks.saveRequestUsage.mockClear();
    const { onStreamComplete } = buildOnStreamComplete({
      provider: "openai",
      model: "gpt-4o",
      connectionId: "conn-1",
      apiKey: "sk-1",
      requestStartTime: Date.now(),
      body: {},
      stream: true,
      finalBody: {},
      translatedBody: {},
      clientRawRequest: { endpoint: "/v1/responses", combo: "outer-combo" },
      pxpipe: null,
      reqTag: "test",
      log: { info: () => {} },
    });
    onStreamComplete({ content: "ok" }, { prompt_tokens: 12, completion_tokens: 8 }, Date.now());
    expect(mocks.saveRequestUsage).toHaveBeenCalledWith(
      expect.objectContaining({ combo: "outer-combo", endpoint: "/v1/responses" }),
    );
  });
});

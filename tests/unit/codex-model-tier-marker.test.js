import { beforeEach, describe, expect, it, vi } from "vitest";
import codex from "../../open-sse/providers/registry/codex.js";
import { getModelUpstreamId } from "../../open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import {
  stripModelContextMarker,
  stripModelServiceTierMarker,
} from "../../open-sse/utils/modelMarkers.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const { executeMock, forcedSSEToJsonMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  forcedSSEToJsonMock: vi.fn(),
}));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({ noAuth: true, execute: executeMock }),
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
    logError: vi.fn(),
  }),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

vi.mock("../../open-sse/handlers/chatCore/sseToJsonHandler.js", () => ({
  handleForcedSSEToJson: forcedSSEToJsonMock,
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");

describe("codex service tier markers", () => {
  it("parses fast and ultrafast markers case-insensitively", () => {
    expect(stripModelServiceTierMarker("cx/gpt-6.2-sol[fast]")).toEqual({
      model: "cx/gpt-6.2-sol",
      serviceTier: "priority",
    });
    expect(stripModelServiceTierMarker("cx/gpt-6.2-sol[ULTRAFAST]")).toEqual({
      model: "cx/gpt-6.2-sol",
      serviceTier: "ultrafast",
    });
  });

  it("preserves [1m] regardless of marker order", () => {
    expect(stripModelServiceTierMarker("cx/gpt-6.2-sol[1m][fast]").model).toBe("cx/gpt-6.2-sol[1m]");
    expect(stripModelServiceTierMarker("cx/gpt-6.2-sol[fast][1m]").model).toBe("cx/gpt-6.2-sol[1m]");
    expect(stripModelContextMarker(stripModelServiceTierMarker("cx/gpt-6.2-sol[1M][ULTRAFAST]").model).model)
      .toBe("cx/gpt-6.2-sol");
  });

  it("strips tier markers before a trailing thinking suffix", () => {
    expect(stripModelServiceTierMarker("cx/gpt-6.2-sol[fast](high)")).toEqual({
      model: "cx/gpt-6.2-sol(high)",
      serviceTier: "priority",
    });
    expect(stripModelServiceTierMarker("cx/gpt-6.2-sol[1m][ultrafast](high)")).toEqual({
      model: "cx/gpt-6.2-sol[1m](high)",
      serviceTier: "ultrafast",
    });
    expect(stripModelServiceTierMarker("cx/gpt-6.2-sol[fast][1m](high)")).toEqual({
      model: "cx/gpt-6.2-sol[1m](high)",
      serviceTier: "priority",
    });
    expect(stripModelServiceTierMarker("cx/gpt-6.2-sol[fast][ultrafast](high)")).toEqual({
      model: "cx/gpt-6.2-sol(high)",
      serviceTier: null,
    });
    expect(stripModelServiceTierMarker("cx/gpt-6.2-sol(high)[fast]")).toEqual({
      model: "cx/gpt-6.2-sol(high)",
      serviceTier: "priority",
    });
  });

  it("returns no tier when fast and ultrafast markers conflict", () => {
    expect(stripModelServiceTierMarker("cx/gpt-6.2-sol[fast][ultrafast]")).toEqual({
      model: "cx/gpt-6.2-sol",
      serviceTier: null,
    });
  });

  it("isolates combo seat tiers per model string", () => {
    const seats = ["cx/gpt-6.2-sol[fast]", "cx/gpt-6.2-sol[ultrafast]"];
    const tiers = seats.map((seat) => stripModelServiceTierMarker(seat).serviceTier);
    expect(tiers).toEqual(["priority", "ultrafast"]);
  });

  it("lists 44 tier variants and maps upstream ids to base models", () => {
    const tierVariants = codex.models.filter((model) => /\[fast\]|\[ultrafast\]$/i.test(model.id));
    expect(tierVariants).toHaveLength(44);
    for (const model of tierVariants) {
      expect(model.upstreamModelId).toBeTruthy();
      expect(getModelUpstreamId("cx", model.id)).toBe(model.upstreamModelId);
    }
  });

  it("inherits capabilities after stripping tier suffixes", () => {
    const baseCaps = getCapabilitiesForModel("codex", "gpt-6.2-sol[1m]");
    const fastCaps = getCapabilitiesForModel("codex", "gpt-6.2-sol[1m][fast]");
    expect(fastCaps.contextWindow).toBe(baseCaps.contextWindow);
  });
});

describe("handleChatCore codex tier injection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executeMock.mockResolvedValue({
      response: new Response("", { status: 200 }),
      url: "https://chatgpt.com/backend-api/codex/responses",
      headers: {},
      transformedBody: null,
    });
    forcedSSEToJsonMock.mockResolvedValue({
      success: true,
      response: new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    });
  });

  async function lastUpstreamBody({ model, serviceTier, sourceFormatOverride, bodyExtra = {}, provider = "codex" }) {
    const body = {
      model,
      messages: [{ role: "user", content: "hello" }],
      stream: false,
      ...bodyExtra,
    };

    await handleChatCore({
      body,
      modelInfo: { provider, model, serviceTier },
      credentials: { accessToken: "test-token", providerSpecificData: {} },
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), line: vi.fn(), fmtThink: vi.fn() },
      connectionId: "conn",
      rtkEnabled: false,
      headroomEnabled: false,
      cavemanEnabled: false,
      ponytailEnabled: false,
      pxpipeEnabled: false,
      sourceFormatOverride,
      clientRawRequest: {
        endpoint: sourceFormatOverride === FORMATS.CLAUDE ? "/v1/messages" : "/v1/responses",
        body,
        headers: {},
      },
    });

    const call = executeMock.mock.calls.at(-1);
    return call?.[0]?.body;
  }

  it("injects service_tier after Anthropic translation and prefers model marker over body", async () => {
    const upstream = await lastUpstreamBody({
      model: "gpt-6.2-sol",
      serviceTier: "ultrafast",
      sourceFormatOverride: FORMATS.CLAUDE,
      bodyExtra: { service_tier: "priority" },
    });
    expect(upstream?.service_tier).toBe("ultrafast");
  });

  it("preserves explicit body service_tier on Codex when the model id has no tier marker", async () => {
    const upstream = await lastUpstreamBody({
      model: "gpt-6.2-sol",
      serviceTier: null,
      sourceFormatOverride: FORMATS.OPENAI,
      bodyExtra: { service_tier: "ultrafast" },
    });
    expect(upstream?.service_tier).toBe("ultrafast");
  });

  it("overrides explicit body service_tier when a [fast] model marker is present", async () => {
    const upstream = await lastUpstreamBody({
      model: "gpt-6.2-sol",
      serviceTier: "priority",
      sourceFormatOverride: FORMATS.OPENAI,
      bodyExtra: { service_tier: "ultrafast" },
    });
    expect(upstream?.service_tier).toBe("priority");
  });

  it("strips tier markers for routing without injecting service_tier on non-codex providers", async () => {
    const upstream = await lastUpstreamBody({
      model: "gpt-5",
      serviceTier: "priority",
      sourceFormatOverride: FORMATS.OPENAI,
      provider: "openai",
    });
    expect(upstream?.service_tier).toBeUndefined();
  });
});
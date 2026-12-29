import { describe, expect, it } from "vitest";

describe("autoPingModels (registry defaults)", () => {
  it("uses gpt-6-luna as the real Codex default and registers it as chat", async () => {
    const {
      getDefaultAutoPingModel,
      modelBelongsToProvider,
      isEligibleAutoPingRegistryModel,
      findRegistryChatModel,
    } = await import("../../src/shared/services/autoPingModels.js");

    expect(getDefaultAutoPingModel("codex")).toBe("gpt-6-luna");
    expect(modelBelongsToProvider("codex", "gpt-6-luna")).toBe(true);
    expect(isEligibleAutoPingRegistryModel(findRegistryChatModel("codex", "gpt-6-luna"))).toBe(true);
  });

  it("uses claude-haiku-5-5 as the real Claude default and registers it as chat", async () => {
    const {
      getDefaultAutoPingModel,
      modelBelongsToProvider,
      findRegistryChatModel,
      isEligibleAutoPingRegistryModel,
    } = await import("../../src/shared/services/autoPingModels.js");

    expect(getDefaultAutoPingModel("claude")).toBe("claude-haiku-5-5");
    expect(modelBelongsToProvider("claude", "claude-haiku-5-5")).toBe(true);
    expect(isEligibleAutoPingRegistryModel(findRegistryChatModel("claude", "claude-haiku-5-5"))).toBe(true);
  });

  it("still accepts claude-haiku-4-5-20251001 when explicitly selected", async () => {
    const {
      assertValidAutoPingPatch,
      resolveEffectiveAutoPingModel,
    } = await import("../../src/shared/services/autoPingModels.js");

    expect(() => assertValidAutoPingPatch("claude", "claude-haiku-4-5-20251001")).not.toThrow();
    const resolved = resolveEffectiveAutoPingModel("claude", {
      autoPingModels: { claude: "claude-haiku-4-5-20251001" },
    });
    expect(resolved.effective).toBe("claude-haiku-4-5-20251001");
  });

  it("keeps Codex and Claude auto-ping model settings independent", async () => {
    const { resolveEffectiveAutoPingModel } = await import("../../src/shared/services/autoPingModels.js");
    const settings = {
      autoPingModels: {
        codex: "gpt-5.6-luna",
        claude: "claude-haiku-4-5-20251001",
      },
    };
    expect(resolveEffectiveAutoPingModel("codex", settings).effective).toBe("gpt-5.6-luna");
    expect(resolveEffectiveAutoPingModel("claude", settings).effective).toBe("claude-haiku-4-5-20251001");
  });

  it("falls back when saved model is missing or disabled without using disabled ids", async () => {
    const {
      resolveEffectiveAutoPingModel,
      listAutoPingModelOptions,
    } = await import("../../src/shared/services/autoPingModels.js");
    const warnings = [];
    const settings = { autoPingModels: { codex: "gpt-removed-model" } };
    const fallback = resolveEffectiveAutoPingModel("codex", settings, {
      warn: (msg) => warnings.push(msg),
    });
    expect(fallback.effective).toBe("gpt-6-luna");
    expect(fallback.usedFallback).toBe(true);
    expect(warnings.length).toBeGreaterThan(0);

    const alternate = listAutoPingModelOptions("codex", ["gpt-6-luna"])[0]?.id;
    expect(alternate).toBeTruthy();
    expect(alternate).not.toBe("gpt-6-luna");

    const savedDefaultDisabled = resolveEffectiveAutoPingModel("codex", {
      autoPingModels: { codex: "gpt-6-luna" },
    }, { disabledIds: ["gpt-6-luna"], warn: () => {} });
    expect(savedDefaultDisabled.effective).toBe(alternate);
    expect(savedDefaultDisabled.effective).not.toBe("gpt-6-luna");
    expect(savedDefaultDisabled.usedFallback).toBe(true);

    const noOverrideDisabledDefault = resolveEffectiveAutoPingModel("codex", {}, {
      disabledIds: ["gpt-6-luna"],
      warn: () => {},
    });
    expect(noOverrideDisabledDefault.effective).toBe(alternate);
    expect(noOverrideDisabledDefault.usedFallback).toBe(true);
  });
});

describe("patchAutoPingModel", () => {
  it("atomically stores independent codex and claude models without clobbering", async () => {
    const { patchAutoPingModel, getSettings } = await import("@/lib/db/repos/settingsRepo.js");
    await patchAutoPingModel("codex", "gpt-5.6-luna");
    await patchAutoPingModel("claude", "claude-haiku-4-5-20251001");
    let settings = await getSettings();
    expect(settings.autoPingModels.codex).toBe("gpt-5.6-luna");
    expect(settings.autoPingModels.claude).toBe("claude-haiku-4-5-20251001");

    await patchAutoPingModel("claude", "claude-haiku-5-5");
    settings = await getSettings();
    expect(settings.autoPingModels.codex).toBe("gpt-5.6-luna");
    expect(settings.autoPingModels.claude).toBe("claude-haiku-5-5");

    await patchAutoPingModel("codex", null);
    const after = await getSettings();
    expect(after.autoPingModels?.codex).toBeUndefined();
    expect(after.autoPingModels.claude).toBe("claude-haiku-5-5");
  });
});

describe("/api/auto-ping", () => {
  it("validates PATCH bodies", async () => {
    const { PATCH } = await import("@/app/api/auto-ping/route.js");

    const unknownProvider = await PATCH(new Request("http://localhost/api/auto-ping", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "openai", model: "gpt-4" }),
    }));
    expect(unknownProvider.status).toBe(400);

    const crossProvider = await PATCH(new Request("http://localhost/api/auto-ping", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "codex", model: "claude-haiku-5-5" }),
    }));
    expect(crossProvider.status).toBe(400);

    const variant = await PATCH(new Request("http://localhost/api/auto-ping", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "codex", model: "gpt-6-luna[1m]" }),
    }));
    expect(variant.status).toBe(400);

    const nonChat = await PATCH(new Request("http://localhost/api/auto-ping", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "codex", model: "gpt-image-2.5" }),
    }));
    expect(nonChat.status).toBe(400);

    const unsafe = await PATCH(new Request("http://localhost/api/auto-ping", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "__proto__", model: "gpt-6-luna" }),
    }));
    expect(unsafe.status).toBe(400);
  });

  it("GET returns codex and claude model state", async () => {
    const { patchAutoPingModel } = await import("@/lib/db/repos/settingsRepo.js");
    const { GET } = await import("@/app/api/auto-ping/route.js");
    await patchAutoPingModel("codex", "gpt-5.6-luna");
    const res = await GET();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.codex.selected).toBe("gpt-5.6-luna");
    expect(json.codex.effective).toBe("gpt-5.6-luna");
    expect(json.codex.default).toBe("gpt-6-luna");
    expect(json.claude.default).toBe("claude-haiku-5-5");
    expect(Array.isArray(json.claude.options)).toBe(true);
  });
});

describe("settings route autoPingModels guard", () => {
  it("rejects direct autoPingModels writes", async () => {
    const { PATCH } = await import("@/app/api/settings/route.js");
    const res = await PATCH(new Request("http://localhost/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ autoPingModels: { codex: "gpt-6-luna" } }),
    }));
    expect(res.status).toBe(400);
  });
});

describe("legacy codexAutoPing settings", () => {
  it("leaves autoPingModels optional while codexAutoPing remains the enable contract", async () => {
    const { resolveEffectiveAutoPingModel } = await import("../../src/shared/services/autoPingModels.js");
    const legacyOnly = { codexAutoPing: { connections: { "a": true } } };
    expect(resolveEffectiveAutoPingModel("codex", legacyOnly).effective).toBe("gpt-6-luna");
    expect(legacyOnly.autoPingModels).toBeUndefined();
  });
});
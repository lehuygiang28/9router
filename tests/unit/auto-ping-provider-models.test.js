import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;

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

  it("excludes gpt-5.6-terra from Codex auto-ping options and PATCH validation", async () => {
    const {
      assertValidAutoPingPatch,
      listAutoPingModelOptions,
      resolveEffectiveAutoPingModel,
    } = await import("../../src/shared/services/autoPingModels.js");
    const options = listAutoPingModelOptions("codex");
    expect(options.some((o) => o.id === "gpt-5.6-terra")).toBe(false);
    expect(() => assertValidAutoPingPatch("codex", "gpt-5.6-terra")).toThrowError(
      expect.objectContaining({ status: 400 }),
    );
    const resolved = resolveEffectiveAutoPingModel("codex", {
      autoPingModels: { codex: "gpt-5.6-terra" },
    }, { warn: () => {} });
    expect(resolved.effective).toBe("gpt-6-luna");
    expect(resolved.usedFallback).toBe(true);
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
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-autoping-db-"));
    process.env.DATA_DIR = tempDir;
    delete global._dbAdapter;
    vi.resetModules();
  });

  afterEach(() => {
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
    delete global._dbAdapter;
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("persists codex and claude under parallel patches (20 rounds)", async () => {
    const { patchAutoPingModel, getSettings } = await import("@/lib/db/repos/settingsRepo.js");
    for (let i = 0; i < 20; i += 1) {
      await Promise.all([
        patchAutoPingModel("codex", "gpt-6-luna"),
        patchAutoPingModel("claude", "claude-haiku-4-5-20251001"),
      ]);
      const settings = await getSettings();
      expect(settings.autoPingModels?.codex).toBe("gpt-6-luna");
      expect(settings.autoPingModels?.claude).toBe("claude-haiku-4-5-20251001");
    }
  });

  it("parallel set and reset do not lose unrelated keys", async () => {
    const { patchAutoPingModel, getSettings } = await import("@/lib/db/repos/settingsRepo.js");
    await patchAutoPingModel("codex", "gpt-5.6-luna");
    await Promise.all([
      patchAutoPingModel("claude", "claude-haiku-5-5"),
      patchAutoPingModel("codex", null),
    ]);
    const settings = await getSettings();
    expect(settings.autoPingModels?.claude).toBe("claude-haiku-5-5");
    expect(settings.autoPingModels?.codex).toBeUndefined();
  });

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
    expect(json.codex.rollup).toBe("idle");
  });

  it("PATCH returns the same provider shape as GET (rollup + connections)", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-autoping-api-"));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tempDir;
    delete global._dbAdapter;
    vi.resetModules();
    try {
      const { patchAutoPingModel, updateSettings } = await import("@/lib/db/repos/settingsRepo.js");
      const { createProviderConnection, updateProviderConnection } = await import("@/lib/localDb.js");
      const { GET, PATCH } = await import("@/app/api/auto-ping/route.js");

      await updateSettings({ codexAutoPing: { connections: { "conn-a": true } } });
      await patchAutoPingModel("codex", "gpt-5.6-luna");

      const conn = await createProviderConnection({
        provider: "codex",
        name: "QA Conn",
        authType: "oauth",
        isActive: true,
        accessToken: "test",
        email: "qa-autoping@example.com",
      });
      const connId = conn.id;
      await updateProviderConnection(connId, {
        autoPingLastResult: {
          at: "2026-01-01T12:00:00.000Z",
          ok: true,
          model: "gpt-6-luna",
          requestedModel: "gpt-5.6-luna",
          fallbackUsed: true,
          status: 400,
          errorCode: "model_not_found",
          errorMessage: "model_not_found",
        },
      });
      await updateSettings({ codexAutoPing: { connections: { [connId]: true } } });

      const getRes = await GET();
      const getCodex = (await getRes.json()).codex;
      expect(getCodex.rollup).toBe("fallback");
      expect(getCodex.connections[connId]).toBeDefined();

      const patchReset = await PATCH(new Request("http://localhost/api/auto-ping", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerId: "codex", model: "" }),
      }));
      expect(patchReset.status).toBe(200);
      const resetCodex = (await patchReset.json()).codex;
      expect(resetCodex.rollup).toBe(getCodex.rollup);
      expect(resetCodex.connections).toEqual(getCodex.connections);
      expect(resetCodex.selected).toBeNull();
      expect(resetCodex.effective).toBe("gpt-6-luna");

      await patchAutoPingModel("codex", "gpt-5.6-luna");
      const patchSet = await PATCH(new Request("http://localhost/api/auto-ping", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerId: "codex", model: "gpt-5.6-luna" }),
      }));
      const setCodex = (await patchSet.json()).codex;
      expect(setCodex.rollup).toBe("fallback");
      expect(setCodex.connections[connId].state).toBe("fallback");
      expect(setCodex.selected).toBe("gpt-5.6-luna");
    } finally {
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
      delete global._dbAdapter;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("auto-ping status rollup and records", () => {
  it("rolls up provider status from opted-in connections", async () => {
    const { buildAutoPingProviderStatus } = await import("../../src/shared/services/autoPingModels.js");
    const settings = {
      codexAutoPing: { connections: { a: true, b: true } },
    };
    const connections = [
      {
        id: "a",
        name: "A",
        autoPingLastResult: {
          at: "2026-01-01T12:00:00.000Z",
          ok: true,
          model: "gpt-6-luna",
          requestedModel: "gpt-5.6-luna",
          fallbackUsed: true,
        },
      },
      {
        id: "b",
        name: "B",
        autoPingLastResult: {
          at: "2026-01-01T11:00:00.000Z",
          ok: true,
          model: "gpt-6-luna",
          requestedModel: "gpt-6-luna",
          fallbackUsed: false,
        },
      },
    ];
    const status = buildAutoPingProviderStatus("codex", settings, connections);
    expect(status.rollup).toBe("fallback");
    expect(status.connections.a.state).toBe("fallback");
    expect(status.connections.b.state).toBe("ok");
  });

  it("picks notice connection from rollup worst state, not newest overall", async () => {
    const {
      pickAutoPingNoticeConnection,
      shouldShowAutoPingResetToDefault,
      buildAutoPingProviderStatus,
    } = await import("../../src/shared/services/autoPingModels.js");
    const settings = { codexAutoPing: { connections: { a: true, b: true } } };
    const connections = [
      {
        id: "a",
        name: "A",
        autoPingLastResult: {
          at: "2026-01-01T10:00:00.000Z",
          ok: true,
          model: "gpt-6-luna",
          requestedModel: "gpt-5.6-luna",
          fallbackUsed: true,
        },
      },
      {
        id: "b",
        name: "B",
        autoPingLastResult: {
          at: "2026-01-01T12:00:00.000Z",
          ok: true,
          model: "gpt-6-luna",
          requestedModel: "gpt-6-luna",
          fallbackUsed: false,
        },
      },
    ];
    const { rollup, connections: byConn } = buildAutoPingProviderStatus("codex", settings, connections);
    expect(rollup).toBe("fallback");
    const noticeRow = pickAutoPingNoticeConnection(rollup, byConn);
    expect(noticeRow.name).toBe("A");
    expect(shouldShowAutoPingResetToDefault({ rollup, selected: "gpt-5.6-luna", defaultModel: "gpt-6-luna" })).toBe(true);
  });

  it("prefers failed rollup notice over newer fallback connection", async () => {
    const {
      pickAutoPingNoticeConnection,
      buildAutoPingProviderStatus,
    } = await import("../../src/shared/services/autoPingModels.js");
    const settings = { codexAutoPing: { connections: { a: true, b: true } } };
    const connections = [
      {
        id: "a",
        name: "A",
        autoPingLastResult: {
          at: "2026-01-01T12:00:00.000Z",
          ok: false,
          model: "gpt-5.6-luna",
          requestedModel: "gpt-5.6-luna",
          errorMessage: "model_not_found",
          status: 400,
        },
      },
      {
        id: "b",
        name: "B",
        autoPingLastResult: {
          at: "2026-01-01T11:00:00.000Z",
          ok: true,
          model: "gpt-6-luna",
          requestedModel: "gpt-5.6-luna",
          fallbackUsed: true,
        },
      },
    ];
    const { rollup, connections: byConn } = buildAutoPingProviderStatus("codex", settings, connections);
    expect(rollup).toBe("failed");
    const noticeRow = pickAutoPingNoticeConnection(rollup, byConn);
    expect(noticeRow.name).toBe("A");
    expect(noticeRow.state).toBe("failed");
  });

  it("returns no notice connection when rollup is ok", async () => {
    const { pickAutoPingNoticeConnection, buildAutoPingProviderStatus } = await import("../../src/shared/services/autoPingModels.js");
    const settings = { codexAutoPing: { connections: { b: true } } };
    const connections = [{
      id: "b",
      autoPingLastResult: {
        at: "2026-01-01T12:00:00.000Z",
        ok: true,
        model: "gpt-6-luna",
        requestedModel: "gpt-6-luna",
      },
    }];
    const { rollup, connections: byConn } = buildAutoPingProviderStatus("codex", settings, connections);
    expect(rollup).toBe("ok");
    expect(pickAutoPingNoticeConnection(rollup, byConn)).toBeNull();
  });

  it("strips token-like substrings from stored error text", async () => {
    const { sanitizeAutoPingErrorText, buildAutoPingLastResult } = await import("../../src/shared/services/autoPingModels.js");
    const raw = "Bearer sk-abcdefghijklmnopqrstuvwxyz123456 model_not_found";
    expect(sanitizeAutoPingErrorText(raw)).not.toContain("sk-");
    const record = buildAutoPingLastResult({
      ok: false,
      model: "gpt-6-luna",
      requestedModel: "gpt-5.6-luna",
      errorMessage: raw,
    });
    expect(record.errorMessage).not.toMatch(/sk-[A-Za-z0-9_-]{8,}/);
  });
});

vi.mock("@/lib/auth/apiRouteAuth", () => ({
  requireProtectedDashboardApi: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/dashboardGuard", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    requireDashboardApiAccess: vi.fn().mockResolvedValue(null),
    isLocalDashboardRequest: vi.fn().mockReturnValue(true),
  };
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
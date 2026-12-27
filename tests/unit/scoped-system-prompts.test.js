import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FORMATS } from "open-sse/translator/formats.js";
import { CLAUDE_BLOCK, RESPONSES_ITEM } from "open-sse/translator/schema/blocks.js";
import { ROLE } from "open-sse/translator/schema/roles.js";
import {
  cloneBodyForScopedInjection,
  injectScopedPrompts,
  resolveScopedPromptTexts,
} from "open-sse/rtk/scopedPrompts.js";
import { injectCustomPrompt } from "open-sse/rtk/customPrompt.js";

const SEP = "\n\n";
let tempDir;
const originalDataDir = process.env.DATA_DIR;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-scoped-sp-"));
  process.env.DATA_DIR = tempDir;
  delete global._dbAdapter;
  vi.resetModules();
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  vi.restoreAllMocks();
});

describe("resolveScopedPromptTexts", () => {
  it("resolves combo outer→inner, then provider, then model", () => {
    const texts = resolveScopedPromptTexts(
      {
        combos: { outer: "COMBO_OUT", inner: "COMBO_IN" },
        providers: { openai: "PROVIDER" },
        models: { openai: { "gpt-4": "MODEL" } },
      },
      { providerId: "openai", modelId: "gpt-4", comboChain: ["outer", "inner"] },
    );
    expect(texts).toEqual(["COMBO_OUT", "COMBO_IN", "PROVIDER", "MODEL"]);
  });

  it("resolves provider alias to canonical id for provider and model maps", () => {
    const texts = resolveScopedPromptTexts(
      {
        providers: { claude: "FROM_CANONICAL" },
        models: { claude: { "claude-sonnet-4": "MODEL_TEXT" } },
      },
      { providerId: "cc", modelId: "claude-sonnet-4", comboChain: [] },
    );
    expect(texts).toEqual(["FROM_CANONICAL", "MODEL_TEXT"]);
  });

  it("looks up model overrides by base id when thinking suffix is present", () => {
    const texts = resolveScopedPromptTexts(
      { models: { openai: { "gpt-4": "BASE_MODEL" } } },
      { providerId: "openai", modelId: "gpt-4(high)", comboChain: [] },
    );
    expect(texts).toEqual(["BASE_MODEL"]);
  });

  it("supports slash model ids (NVIDIA NIM)", () => {
    const modelId = "nvidia/nemotron-3-ultra-550b-a55b";
    const texts = resolveScopedPromptTexts(
      { models: { nvidia: { [modelId]: "NEMO_SYS" } } },
      { providerId: "nvidia", modelId, comboChain: [] },
    );
    expect(texts).toEqual(["NEMO_SYS"]);
  });
});

describe("injectScopedPrompts stacking and formats", () => {
  it("stacks client → global → combo → provider → model on OpenAI chat", () => {
    const body = {
      messages: [
        { role: ROLE.SYSTEM, content: "CLIENT" },
        { role: ROLE.USER, content: "hi" },
      ],
    };
    injectCustomPrompt(body, FORMATS.OPENAI, "GLOBAL");
    const { body: out, applied } = injectScopedPrompts(body, FORMATS.OPENAI, {
      combos: { outer: "OUTER", inner: "INNER" },
      providers: { openai: "PROVIDER" },
      models: { openai: { "gpt-4": "MODEL" } },
    }, {
      providerId: "openai",
      modelId: "gpt-4",
      comboChain: ["outer", "inner"],
    });
    expect(applied).toBe(4);
    const sys = out.messages.find((m) => m.role === ROLE.SYSTEM);
    expect(sys.content).toContain("CLIENT");
    expect(sys.content).toContain("GLOBAL");
    expect(sys.content).toContain("OUTER");
    expect(sys.content).toContain("INNER");
    expect(sys.content).toContain("PROVIDER");
    expect(sys.content).toContain("MODEL");
  });

  it("keeps a single system message for NVIDIA when provider and model prompts apply", () => {
    const body = { messages: [{ role: ROLE.USER, content: "ping" }] };
    const { body: out } = injectScopedPrompts(body, FORMATS.OPENAI, {
      providers: { nvidia: "NV_PROVIDER" },
      models: { nvidia: { "meta/llama-3.3-70b-instruct": "NV_MODEL" } },
    }, {
      providerId: "nvidia",
      modelId: "meta/llama-3.3-70b-instruct",
      comboChain: [],
    });
    const systemish = out.messages.filter((m) => m.role === ROLE.SYSTEM || m.role === ROLE.DEVELOPER);
    expect(systemish.length).toBe(1);
    expect(systemish[0].content).toContain("NV_PROVIDER");
    expect(systemish[0].content).toContain("NV_MODEL");
  });

  it("clones the request body (seat isolation) before mutating", () => {
    const body = { messages: [{ role: ROLE.USER, content: "hi" }] };
    const snapshot = JSON.stringify(body);
    const { body: out, applied } = injectScopedPrompts(body, FORMATS.OPENAI, {
      providers: { openai: "SCOPED" },
    }, { providerId: "openai", modelId: "gpt-4", comboChain: [] });
    expect(applied).toBe(1);
    expect(JSON.stringify(body)).toBe(snapshot);
    expect(out).not.toBe(body);
    expect(out.messages).not.toBe(body.messages);
    expect(out.messages[0]).not.toBe(body.messages[0]);
  });

  it("cloneBodyForScopedInjection deep-clones nested system fields", () => {
    const body = {
      system: [{ type: CLAUDE_BLOCK.TEXT, text: "base", cache_control: { type: "ephemeral" } }],
      messages: [{ role: ROLE.USER, content: [{ type: CLAUDE_BLOCK.TEXT, text: "u" }] }],
    };
    const copy = cloneBodyForScopedInjection(body);
    copy.system[0].text = "mutated";
    copy.messages[0].content[0].text = "mutated";
    expect(body.system[0].text).toBe("base");
    expect(body.messages[0].content[0].text).toBe("u");
  });

  it("injects into Claude system blocks", () => {
    const body = { system: "CLAUDE_BASE", messages: [{ role: ROLE.USER, content: "x" }] };
    const { body: out } = injectScopedPrompts(body, FORMATS.CLAUDE, {
      providers: { claude: "CLAUDE_SCOPED" },
    }, { providerId: "claude", modelId: "claude-sonnet-4", comboChain: [] });
    expect(out.system).toBe(`CLAUDE_BASE${SEP}CLAUDE_SCOPED`);
  });

  it("injects into Gemini systemInstruction parts", () => {
    const body = {
      systemInstruction: { parts: [{ text: "GEM_BASE" }] },
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
    };
    const { body: out } = injectScopedPrompts(body, FORMATS.GEMINI, {
      providers: { gemini: "GEM_SCOPED" },
    }, { providerId: "gemini", modelId: "gemini-2.0-flash", comboChain: [] });
    const parts = out.systemInstruction.parts.map((p) => p.text);
    expect(parts).toContain("GEM_BASE");
    expect(parts).toContain("GEM_SCOPED");
  });

  it("injects into Responses API input[] system messages", () => {
    const body = {
      input: [
        {
          type: RESPONSES_ITEM.MESSAGE,
          role: ROLE.SYSTEM,
          content: [{ type: RESPONSES_ITEM.INPUT_TEXT, text: "RESP_BASE" }],
        },
        { type: RESPONSES_ITEM.MESSAGE, role: ROLE.USER, content: [{ type: RESPONSES_ITEM.INPUT_TEXT, text: "hi" }] },
      ],
    };
    const { body: out } = injectScopedPrompts(body, FORMATS.OPENAI, {
      providers: { openai: "RESP_SCOPED" },
    }, { providerId: "openai", modelId: "gpt-4.1", comboChain: [] });
    const sys = out.input.find((i) => i.type === RESPONSES_ITEM.MESSAGE && i.role === ROLE.SYSTEM);
    const texts = sys.content.map((c) => c.text);
    expect(texts.some((t) => t.includes("RESP_BASE"))).toBe(true);
    expect(texts.some((t) => t.includes("RESP_SCOPED"))).toBe(true);
    expect(out.input.filter((i) => i.type === RESPONSES_ITEM.MESSAGE && i.role === ROLE.SYSTEM).length).toBe(1);
  });
});

describe("patchScopedPrompt (settings repo)", () => {
  it("atomically upserts and removes scoped entries", async () => {
    const { patchScopedPrompt, normalizeScopedPrompts, getSettings } = await import("@/lib/db/repos/settingsRepo.js");

    await patchScopedPrompt({ scope: "provider", providerId: "openai", prompt: "  hello  " });
    let settings = await getSettings();
    expect(normalizeScopedPrompts(settings).providers.openai).toBe("hello");

    await patchScopedPrompt({
      scope: "model",
      providerId: "openai",
      modelId: "gpt-4",
      prompt: "model text",
    });
    settings = await getSettings();
    expect(normalizeScopedPrompts(settings).models.openai["gpt-4"]).toBe("model text");

    await patchScopedPrompt({ scope: "combo", comboId: "combo-1", prompt: "combo text" });
    settings = await getSettings();
    expect(normalizeScopedPrompts(settings).combos["combo-1"]).toBe("combo text");

    await patchScopedPrompt({ scope: "model", providerId: "openai", modelId: "gpt-4", prompt: "" });
    settings = await getSettings();
    expect(normalizeScopedPrompts(settings).models.openai?.["gpt-4"]).toBeUndefined();

    await patchScopedPrompt({ scope: "provider", providerId: "openai", prompt: "" });
    await patchScopedPrompt({ scope: "combo", comboId: "combo-1", prompt: "" });
    settings = await getSettings();
    const norm = normalizeScopedPrompts(settings);
    expect(norm.providers.openai).toBeUndefined();
    expect(norm.combos["combo-1"]).toBeUndefined();
    expect(settings.scopedPrompts).toBeUndefined();
  });

  it("rejects unsafe keys and invalid scope", async () => {
    const { patchScopedPrompt } = await import("@/lib/db/repos/settingsRepo.js");
    await expect(patchScopedPrompt({ scope: "nope" })).rejects.toMatchObject({ status: 400 });
    await expect(patchScopedPrompt({ scope: "provider", providerId: "__proto__", prompt: "x" }))
      .rejects.toMatchObject({ status: 400 });
  });
});

describe("/api/system-prompts", () => {
  it("validates PATCH bodies", async () => {
    const { PATCH } = await import("@/app/api/system-prompts/route.js");

    const badScope = await PATCH(new Request("http://localhost/api/system-prompts", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "bogus", providerId: "openai", prompt: "x" }),
    }));
    expect(badScope.status).toBe(400);

    const badPrompt = await PATCH(new Request("http://localhost/api/system-prompts", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "provider", providerId: "openai", prompt: 42 }),
    }));
    expect(badPrompt.status).toBe(400);
  });

  it("GET returns normalized scoped prompts", async () => {
    const { patchScopedPrompt } = await import("@/lib/db/repos/settingsRepo.js");
    const { GET } = await import("@/app/api/system-prompts/route.js");
    await patchScopedPrompt({ scope: "provider", providerId: "openai", prompt: "from-get" });
    const res = await GET();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.providers.openai).toBe("from-get");
  });
});

describe("combo delete clears scoped combo prompt", () => {
  it("calls patchScopedPrompt with empty prompt after delete", async () => {
    vi.resetModules();
    const patchScopedPrompt = vi.fn(async () => ({}));
    vi.doMock("@/lib/localDb", () => ({
      getComboById: vi.fn(async () => ({ id: "c1", name: "my-combo" })),
      deleteCombo: vi.fn(async () => true),
    }));
    vi.doMock("@/lib/db/repos/settingsRepo.js", () => ({ patchScopedPrompt }));
    vi.doMock("open-sse/services/combo.js", () => ({ resetComboRotation: vi.fn() }));

    const { DELETE } = await import("@/app/api/combos/[id]/route.js");
    const res = await DELETE(new Request("http://localhost"), { params: Promise.resolve({ id: "c1" }) });
    expect(res.status).toBe(200);
    expect(patchScopedPrompt).toHaveBeenCalledWith({ scope: "combo", comboId: "c1", prompt: "" });
  });
});

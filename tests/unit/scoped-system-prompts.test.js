import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FORMATS } from "open-sse/translator/formats.js";
import { CLAUDE_BLOCK, RESPONSES_ITEM } from "open-sse/translator/schema/blocks.js";
import { ROLE } from "open-sse/translator/schema/roles.js";
import {
  cloneBodyForScopedInjection,
  injectScopedPrompts,
  resolveScopedPromptMessages,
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

function msgs(...pairs) {
  return pairs.map(([role, content]) => ({ role, content }));
}

describe("resolveScopedPromptMessages", () => {
  it("resolves combo outer→inner, then provider, then model (message arrays)", () => {
    const ordered = resolveScopedPromptMessages(
      {
        combos: {
          outer: msgs(["system", "COMBO_OUT"], ["user", "combo-user"]),
          inner: msgs(["system", "COMBO_IN"]),
        },
        providers: { openai: msgs(["system", "PROVIDER"]) },
        models: { openai: { "gpt-4": msgs(["system", "MODEL"]) } },
      },
      { providerId: "openai", modelId: "gpt-4", comboChain: ["outer", "inner"] },
    );
    expect(ordered.map((m) => `${m.role}:${m.content}`)).toEqual([
      "system:COMBO_OUT",
      "user:combo-user",
      "system:COMBO_IN",
      "system:PROVIDER",
      "system:MODEL",
    ]);
  });

  it("normalizes legacy plain-string scope entries", () => {
    const ordered = resolveScopedPromptMessages(
      {
        combos: { c1: "LEGACY_COMBO" },
        providers: { openai: "LEGACY_PROVIDER" },
        models: { openai: { "gpt-4": "LEGACY_MODEL" } },
      },
      { providerId: "openai", modelId: "gpt-4", comboChain: ["c1"] },
    );
    expect(ordered).toEqual([
      { role: "system", content: "LEGACY_COMBO" },
      { role: "system", content: "LEGACY_PROVIDER" },
      { role: "system", content: "LEGACY_MODEL" },
    ]);
    expect(resolveScopedPromptTexts(
      { providers: { openai: "P" } },
      { providerId: "openai", modelId: "m", comboChain: [] },
    )).toEqual(["P"]);
  });

  it("resolves provider alias to canonical id for provider and model maps", () => {
    const ordered = resolveScopedPromptMessages(
      {
        providers: { claude: msgs(["system", "FROM_CANONICAL"]) },
        models: { claude: { "claude-sonnet-4": msgs(["developer", "MODEL_DEV"]) } },
      },
      { providerId: "cc", modelId: "claude-sonnet-4", comboChain: [] },
    );
    expect(ordered).toEqual([
      { role: "system", content: "FROM_CANONICAL" },
      { role: "developer", content: "MODEL_DEV" },
    ]);
  });
});

describe("injectScopedPrompts stacking, roles, and formats", () => {
  it("stacks client → global → combo → provider → model system text on OpenAI chat", () => {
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

  it("injects developer, user, and assistant priming before client turns on OpenAI chat", () => {
    const body = {
      messages: [
        { role: ROLE.SYSTEM, content: "CLIENT_SYS" },
        { role: ROLE.USER, content: "real-user" },
      ],
    };
    const { body: out } = injectScopedPrompts(body, FORMATS.OPENAI, {
      providers: {
        openai: msgs(
          ["developer", "DEV_NOTE"],
          ["user", "FEW_USER"],
          ["assistant", "FEW_ASST"],
        ),
      },
    }, { providerId: "openai", modelId: "gpt-4", comboChain: [] });

    const roles = out.messages.map((m) => m.role);
    expect(roles.slice(0, 4)).toEqual([ROLE.SYSTEM, ROLE.DEVELOPER, ROLE.USER, ROLE.ASSISTANT]);
    expect(roles[4]).toBe(ROLE.USER);
    expect(out.messages[4].content).toBe("real-user");
    expect(out.messages[1].content).toBe("DEV_NOTE");
  });

  it("is idempotent on retry when the same priming block is already present", () => {
    const scoped = { providers: { openai: msgs(["user", "PRIME"], ["assistant", "PRIME_REPLY"]) } };
    const ctx = { providerId: "openai", modelId: "gpt-4", comboChain: [] };
    const base = { messages: [{ role: ROLE.USER, content: "hi" }] };
    const first = injectScopedPrompts(base, FORMATS.OPENAI, scoped, ctx);
    const second = injectScopedPrompts(first.body, FORMATS.OPENAI, scoped, ctx);
    expect(first.applied).toBe(2);
    expect(second.applied).toBe(0);
    expect(second.body.messages).toEqual(first.body.messages);
  });

  it("clones the request body (seat isolation) before mutating", () => {
    const body = { messages: [{ role: ROLE.USER, content: "hi" }] };
    const snapshot = JSON.stringify(body);
    const { body: out, applied } = injectScopedPrompts(body, FORMATS.OPENAI, {
      providers: { openai: msgs(["system", "SCOPED"]) },
    }, { providerId: "openai", modelId: "gpt-4", comboChain: [] });
    expect(applied).toBe(1);
    expect(JSON.stringify(body)).toBe(snapshot);
    expect(out).not.toBe(body);
    expect(out.messages).not.toBe(body.messages);
    expect(out.messages[0]).not.toBe(body.messages[0]);
  });

  it("cloneBodyForScopedInjection deep-clones Gemini contents[]", () => {
    const body = {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      systemInstruction: { parts: [{ text: "sys" }] },
    };
    const copy = cloneBodyForScopedInjection(body);
    copy.contents.push({ role: "model", parts: [{ text: "extra" }] });
    expect(body.contents).toHaveLength(1);
    copy.contents[0].parts[0].text = "mutated";
    expect(body.contents[0].parts[0].text).toBe("hi");
  });

  it("injects user/model priming into Gemini contents in order", () => {
    const body = {
      systemInstruction: { parts: [{ text: "BASE" }] },
      contents: [{ role: "user", parts: [{ text: "client" }] }],
    };
    const { body: out } = injectScopedPrompts(body, FORMATS.GEMINI, {
      providers: {
        gemini: msgs(["user", "PRIME_U"], ["assistant", "PRIME_A"]),
      },
    }, { providerId: "gemini", modelId: "gemini-2.0-flash", comboChain: [] });
    expect(out.contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
    expect(out.contents[0].parts[0].text).toBe("PRIME_U");
    expect(out.contents[1].parts[0].text).toBe("PRIME_A");
    expect(out.contents[2].parts[0].text).toBe("client");
  });

  it("injects developer and priming into Responses input[]", () => {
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
      providers: { openai: msgs(["developer", "DEV"], ["user", "SHOT"]) },
    }, { providerId: "openai", modelId: "gpt-4.1", comboChain: [] });
    expect(out.input[0].role).toBe(ROLE.SYSTEM);
    expect(out.input[1].role).toBe(ROLE.DEVELOPER);
    expect(out.input[2].role).toBe(ROLE.USER);
    expect(out.input[2].content[0].text).toBe("SHOT");
    expect(out.input[3].role).toBe(ROLE.USER);
    expect(out.input[3].content[0].text).toBe("hi");
  });

  it("routes Claude developer scoped text into body.system, never body.messages", () => {
    const body = { system: "BASE", messages: [{ role: ROLE.USER, content: "x" }] };
    const { body: out } = injectScopedPrompts(body, FORMATS.CLAUDE, {
      providers: { claude: msgs(["developer", "DEV_SCOPED"]) },
    }, { providerId: "claude", modelId: "claude-sonnet-4", comboChain: [] });
    expect(out.system).toContain("DEV_SCOPED");
    expect(out.messages.some((m) => m.role === ROLE.DEVELOPER)).toBe(false);
  });

  it("uses output_text for assistant and input_text for user on OpenAI Responses priming", () => {
    const body = {
      input: [
        { type: RESPONSES_ITEM.MESSAGE, role: ROLE.USER, content: [{ type: RESPONSES_ITEM.INPUT_TEXT, text: "client" }] },
      ],
    };
    const { body: out } = injectScopedPrompts(body, FORMATS.OPENAI_RESPONSES, {
      providers: { openai: msgs(["user", "U1"], ["assistant", "A1"]) },
    }, { providerId: "openai", modelId: "gpt-4.1", comboChain: [] });
    const userTurn = out.input.find((i) => i.role === ROLE.USER && i.content?.[0]?.text === "U1");
    const asstTurn = out.input.find((i) => i.role === ROLE.ASSISTANT && i.content?.[0]?.text === "A1");
    expect(userTurn.content[0].type).toBe(RESPONSES_ITEM.INPUT_TEXT);
    expect(asstTurn.content[0].type).toBe(RESPONSES_ITEM.OUTPUT_TEXT);
  });

  it("applies all system scopes before non-system priming (cross-scope order)", () => {
    const body = { messages: [{ role: ROLE.USER, content: "client" }] };
    const { body: out } = injectScopedPrompts(body, FORMATS.OPENAI, {
      combos: { outer: msgs(["user", "C_USER"], ["assistant", "C_ASST"]) },
      providers: { openai: msgs(["system", "PROV_SYS"]) },
      models: { openai: { "gpt-4": msgs(["user", "M_USER"]) } },
    }, {
      providerId: "openai",
      modelId: "gpt-4",
      comboChain: ["outer"],
    });
    expect(out.messages.map((m) => m.role)).toEqual([
      ROLE.SYSTEM,
      ROLE.USER,
      ROLE.ASSISTANT,
      ROLE.USER,
      ROLE.USER,
    ]);
    expect(out.messages[0].content).toContain("PROV_SYS");
    expect(out.messages[1].content).toBe("C_USER");
    expect(out.messages[2].content).toBe("C_ASST");
    expect(out.messages[3].content).toBe("M_USER");
    expect(out.messages[4].content).toBe("client");
  });

  it("keeps later system scope out of an earlier developer message", () => {
    const body = { messages: [{ role: ROLE.USER, content: "client" }] };
    const { body: out } = injectScopedPrompts(body, FORMATS.OPENAI, {
      combos: { c: msgs(["developer", "DEV"]) },
      providers: { openai: msgs(["system", "PROV_SYS"]) },
    }, { providerId: "openai", modelId: "gpt-4", comboChain: ["c"] });
    expect(out.messages[0].role).toBe(ROLE.SYSTEM);
    expect(out.messages[0].content).toContain("PROV_SYS");
    expect(out.messages[1].role).toBe(ROLE.DEVELOPER);
    expect(out.messages[1].content).toBe("DEV");
    expect(out.messages[2].content).toBe("client");
  });

  it("injects into Claude system blocks and priming messages", () => {
    const body = { system: "CLAUDE_BASE", messages: [{ role: ROLE.USER, content: "x" }] };
    const { body: out } = injectScopedPrompts(body, FORMATS.CLAUDE, {
      providers: {
        claude: msgs(["system", "CLAUDE_SCOPED"], ["user", "PRIME"]),
      },
    }, { providerId: "claude", modelId: "claude-sonnet-4", comboChain: [] });
    expect(out.system).toBe(`CLAUDE_BASE${SEP}CLAUDE_SCOPED`);
    expect(out.messages[0].role).toBe(ROLE.USER);
    expect(out.messages[0].content).toBe("PRIME");
    expect(out.messages[1].content).toBe("x");
  });
});

describe("normalizeScopedPrompts read hardening", () => {
  it("drops unsafe keys from providers, combos, and model maps", async () => {
    const { normalizeScopedPrompts } = await import("@/lib/db/repos/settingsRepo.js");
    const norm = normalizeScopedPrompts({
      scopedPrompts: {
        providers: { __proto__: "evil", openai: "ok" },
        combos: { constructor: "evil", "combo-1": [{ role: "system", content: "c" }] },
        models: { prototype: { "gpt-4": "m" }, openai: { __proto__: "m2", "gpt-4": "good" } },
      },
    });
    expect(norm.providers.openai).toEqual([{ role: "system", content: "ok" }]);
    expect(Object.hasOwn(norm.providers, "__proto__")).toBe(false);
    expect(norm.combos["combo-1"]).toEqual([{ role: "system", content: "c" }]);
    expect(Object.hasOwn(norm.combos, "constructor")).toBe(false);
    expect(norm.models.openai?.["gpt-4"]).toEqual([{ role: "system", content: "good" }]);
    expect(Object.hasOwn(norm.models, "prototype")).toBe(false);
  });
});

describe("patchScopedPrompt (settings repo)", () => {
  it("atomically upserts message arrays and removes scoped entries", async () => {
    const { patchScopedPrompt, normalizeScopedPrompts, getSettings, parsePatchScopedMessages } = await import("@/lib/db/repos/settingsRepo.js");

    expect(parsePatchScopedMessages({ prompt: "  hello  " })).toEqual([{ role: "system", content: "hello" }]);
    expect(parsePatchScopedMessages({
      messages: [{ role: "developer", content: "d" }, { content: "default-sys" }],
    })).toEqual([
      { role: "developer", content: "d" },
      { role: "system", content: "default-sys" },
    ]);

    await patchScopedPrompt({
      scope: "provider",
      providerId: "openai",
      messages: msgs(["system", "hello"]),
    });
    let settings = await getSettings();
    expect(normalizeScopedPrompts(settings).providers.openai).toEqual([{ role: "system", content: "hello" }]);

    await patchScopedPrompt({
      scope: "model",
      providerId: "openai",
      modelId: "gpt-4",
      prompt: "model text",
    });
    settings = await getSettings();
    expect(normalizeScopedPrompts(settings).models.openai["gpt-4"]).toEqual([{ role: "system", content: "model text" }]);

    await patchScopedPrompt({ scope: "combo", comboId: "combo-1", messages: msgs(["user", "combo text"]) });
    settings = await getSettings();
    expect(normalizeScopedPrompts(settings).combos["combo-1"]).toEqual([{ role: "user", content: "combo text" }]);

    await patchScopedPrompt({ scope: "model", providerId: "openai", modelId: "gpt-4", messages: [] });
    settings = await getSettings();
    expect(normalizeScopedPrompts(settings).models.openai?.["gpt-4"]).toBeUndefined();

    await patchScopedPrompt({ scope: "provider", providerId: "openai", messages: [] });
    await patchScopedPrompt({ scope: "combo", comboId: "combo-1", messages: [] });
    settings = await getSettings();
    const norm = normalizeScopedPrompts(settings);
    expect(norm.providers.openai).toBeUndefined();
    expect(norm.combos["combo-1"]).toBeUndefined();
    expect(settings.scopedPrompts).toBeUndefined();
  });

  it("rejects unsafe keys and invalid scope", async () => {
    const { patchScopedPrompt, parsePatchScopedMessages } = await import("@/lib/db/repos/settingsRepo.js");
    await expect(patchScopedPrompt({ scope: "nope" })).rejects.toMatchObject({ status: 400 });
    await expect(patchScopedPrompt({ scope: "provider", providerId: "__proto__", prompt: "x" }))
      .rejects.toMatchObject({ status: 400 });
    expect(() => parsePatchScopedMessages({ messages: [{ role: "tool", content: "x" }] }))
      .toThrowError(expect.objectContaining({ status: 400 }));
    expect(() => parsePatchScopedMessages({ messages: "nope" }))
      .toThrowError(expect.objectContaining({ status: 400 }));
    expect(() => parsePatchScopedMessages({ messages: [{ role: "user", content: 12 }] }))
      .toThrowError(expect.objectContaining({ status: 400 }));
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

    const badRole = await PATCH(new Request("http://localhost/api/system-prompts", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "provider",
        providerId: "openai",
        messages: [{ role: "narrator", content: "x" }],
      }),
    }));
    expect(badRole.status).toBe(400);

    const protoKey = await PATCH(new Request("http://localhost/api/system-prompts", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "provider", providerId: "__proto__", messages: [{ content: "x" }] }),
    }));
    expect(protoKey.status).toBe(400);
  });

  it("GET returns normalized scoped prompts as message arrays", async () => {
    const { patchScopedPrompt } = await import("@/lib/db/repos/settingsRepo.js");
    const { GET } = await import("@/app/api/system-prompts/route.js");
    await patchScopedPrompt({
      scope: "provider",
      providerId: "openai",
      messages: msgs(["system", "from-get"], ["user", "u1"]),
    });
    const res = await GET();
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.providers.openai).toEqual([
      { role: "system", content: "from-get" },
      { role: "user", content: "u1" },
    ]);
  });
});

describe("combo delete clears scoped combo prompt", () => {
  it("calls patchScopedPrompt with empty messages after delete", async () => {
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
    expect(patchScopedPrompt).toHaveBeenCalledWith({ scope: "combo", comboId: "c1", messages: [] });
  });
});

describe("combo-chain AsyncLocalStorage isolation", () => {
  it("keeps parallel async combo chains independent", async () => {
    const storage = new AsyncLocalStorage();
    const read = () => [...(storage.getStore() || [])];
    const nest = (id, fn) => storage.run(read().concat(id), fn);

    const [a, b] = await Promise.all([
      nest("outer", () => new Promise((resolve) => {
        setTimeout(() => {
          nest("inner", () => resolve(read()));
        }, 5);
      })),
      nest("other", () => new Promise((resolve) => {
        setTimeout(() => resolve(read()), 5);
      })),
    ]);
    expect(a).toEqual(["outer", "inner"]);
    expect(b).toEqual(["other"]);
  });
});
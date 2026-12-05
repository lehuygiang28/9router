// Codex (cx/) speaks the Responses API. Chat Completions and Cursor's
// responses-shaped body on /v1/chat/completions have to round-trip the fields
// Codex actually accepts, and must not lock the account on a bad model name.
import { describe, expect, it, vi } from "vitest";
import "../translator/registerAll.js";
import { openaiToOpenAIResponsesRequest } from "../../open-sse/translator/request/openai-responses.js";
import { openaiResponsesToOpenAIResponse } from "../../open-sse/translator/response/openai-responses.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";
import { CodexExecutor, isKnownCodexModel } from "../../open-sse/executors/codex.js";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import * as proxyFetchModule from "../../open-sse/utils/proxyFetch.js";

const credentials = { connectionId: "fixture", accessToken: "fixture-token" };

function chat(extra = {}) {
  return {
    model: "gpt-6.2-sol",
    messages: [{ role: "user", content: "Say hi" }],
    ...extra,
  };
}

describe("chat → Codex Responses request fields", () => {
  it("maps tool_choice required, none, and a named function", () => {
    const tools = [{ type: "function", function: { name: "get_time", parameters: { type: "object", properties: {} } } }];
    expect(openaiToOpenAIResponsesRequest("gpt-6.2-sol", chat({ tools, tool_choice: "required" }), true, null).tool_choice).toBe("required");
    expect(openaiToOpenAIResponsesRequest("gpt-6.2-sol", chat({ tools, tool_choice: "none" }), true, null).tool_choice).toBe("none");
    expect(openaiToOpenAIResponsesRequest("gpt-6.2-sol", chat({
      tools,
      tool_choice: { type: "function", function: { name: "get_time" } },
    }), true, null).tool_choice).toEqual({ type: "function", name: "get_time" });
  });

  it("clips a long tool_choice name to the declared tool and drops an undeclared name", () => {
    const long = "t".repeat(140);
    const tools = [{ type: "function", function: { name: long, parameters: { type: "object", properties: {} } } }];
    const clipped = openaiToOpenAIResponsesRequest("gpt-6.2-sol", chat({
      tools,
      tool_choice: { type: "function", function: { name: long } },
    }), true, null);
    expect(clipped.tool_choice).toEqual({ type: "function", name: long.slice(0, 128) });
    const missing = openaiToOpenAIResponsesRequest("gpt-6.2-sol", chat({
      tools,
      tool_choice: { type: "function", function: { name: "not_declared" } },
    }), true, null);
    expect(missing.tool_choice).toBeUndefined();
  });

  it("passes parallel_tool_calls through", () => {
    expect(openaiToOpenAIResponsesRequest("gpt-6.2-sol", chat({ parallel_tool_calls: true }), true, null).parallel_tool_calls).toBe(true);
    expect(openaiToOpenAIResponsesRequest("gpt-6.2-sol", chat({ parallel_tool_calls: false }), true, null).parallel_tool_calls).toBe(false);
  });

  it("maps json_schema and json_object onto text.format", () => {
    const schema = {
      type: "json_schema",
      json_schema: {
        name: "cap",
        strict: true,
        schema: { type: "object", properties: { capital: { type: "string" } }, required: ["capital"], additionalProperties: false },
      },
    };
    const out = openaiToOpenAIResponsesRequest("gpt-6.2-sol", chat({ response_format: schema }), true, null);
    expect(out.response_format).toBeUndefined();
    expect(out.text.format).toEqual({
      type: "json_schema",
      name: "cap",
      strict: true,
      schema: schema.json_schema.schema,
    });
    const objectMode = openaiToOpenAIResponsesRequest("gpt-6.2-sol", chat({ response_format: { type: "json_object" } }), true, null);
    expect(objectMode.text.format).toEqual({ type: "json_object" });
  });

  it("maps max_tokens and max_completion_tokens to max_output_tokens", () => {
    expect(openaiToOpenAIResponsesRequest("gpt-6.2-sol", chat({ max_tokens: 16 }), true, null).max_output_tokens).toBe(16);
    const completion = openaiToOpenAIResponsesRequest("gpt-6.2-sol", chat({ max_completion_tokens: 16 }), true, null);
    expect(completion.max_output_tokens).toBe(16);
    expect(completion.max_tokens).toBeUndefined();
    expect(completion.max_completion_tokens).toBeUndefined();
  });

  it("translates messages when an empty input array is also present", () => {
    const out = openaiToOpenAIResponsesRequest("gpt-6.2-sol", {
      model: "gpt-6.2-sol",
      input: [],
      messages: [{ role: "user", content: "Say hi" }],
    }, true, null);
    expect(out._clientError).toBeUndefined();
    const user = out.input.find((item) => item.role === "user");
    expect(user.content[0].text).toBe("Say hi");
  });

  it("rejects empty messages and an invalid role", () => {
    expect(openaiToOpenAIResponsesRequest("gpt-6.2-sol", { model: "gpt-6.2-sol", messages: [] }, true, null))
      .toEqual({ _clientError: { status: 400, message: "messages must not be empty" } });
    expect(openaiToOpenAIResponsesRequest("gpt-6.2-sol", {
      model: "gpt-6.2-sol",
      messages: [{ role: "wizard", content: "x" }],
    }, true, null)._clientError.message).toBe("Invalid message role: wizard");
  });

  it("keeps a legacy function-role tool result", () => {
    const out = openaiToOpenAIResponsesRequest("gpt-6.2-sol", {
      model: "gpt-6.2-sol",
      messages: [
        { role: "user", content: "weather" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_w", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Hanoi\"}" } }] },
        { role: "function", name: "get_weather", content: "24C" },
      ],
    }, true, null);
    const result = out.input.find((item) => item.type === "function_call_output");
    expect(result).toMatchObject({ call_id: "call_w", output: "24C" });
  });

  it("keeps a Cursor custom tool as a custom_tool_call with raw input", () => {
    const patch = "*** Begin Patch\n*** Update File: a.txt\n@@\n-old\n+new\n*** End Patch";
    const out = openaiToOpenAIResponsesRequest("gpt-6.2-sol", {
      model: "gpt-6.2-sol",
      messages: [
        { role: "user", content: "edit" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_patch", type: "function", function: { name: "ApplyPatch", arguments: JSON.stringify({ input: patch }) } }],
        },
      ],
      tools: [{ type: "custom", name: "ApplyPatch", format: { type: "grammar", syntax: "lark", definition: "start: /.+/ " } }],
    }, true, null);
    const call = out.input.find((item) => item.type === "custom_tool_call");
    expect(call).toMatchObject({ name: "ApplyPatch", call_id: "call_patch", input: patch });
    expect(out.tools[0].type).toBe("custom");
  });
});

describe("Codex executor keeps supported fields and drops the rest", () => {
  it("sends max_output_tokens, tool_choice, parallel_tool_calls and text.format on Sol", () => {
    const body = new CodexExecutor().transformRequest("gpt-6.2-sol", {
      model: "gpt-6.2-sol",
      input: "hi",
      tools: [{ type: "function", name: "get_time", parameters: { type: "object", properties: {} } }],
      tool_choice: "required",
      parallel_tool_calls: true,
      max_output_tokens: 16,
      text: { format: { type: "json_object" } },
      temperature: 0.2,
      top_p: 0.5,
      seed: 1,
      stop: ["10"],
    }, true, credentials);

    expect(body.max_output_tokens).toBe(16);
    expect(body.tool_choice).toBe("required");
    expect(body.parallel_tool_calls).toBe(true);
    expect(body.text).toEqual({ format: { type: "json_object" } });
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect(body.seed).toBeUndefined();
    expect(body.stop).toBeUndefined();
  });

  it("keeps an explicit parallel_tool_calls on a non-lite model", () => {
    const body = new CodexExecutor().transformRequest("gpt-6.2-astra", {
      model: "gpt-6.2-astra",
      input: "hi",
      parallel_tool_calls: true,
      max_output_tokens: 32,
    }, true, credentials);
    expect(body.parallel_tool_calls).toBe(true);
    expect(body.max_output_tokens).toBe(32);
  });

  it("does not call Codex for an unknown model and does not look like a cooldown", async () => {
    const fetchMock = vi.spyOn(proxyFetchModule, "proxyAwareFetch").mockResolvedValue({ ok: true, status: 200, headers: new Map() });
    const result = await new CodexExecutor().execute({
      model: "nope",
      body: { model: "nope", input: "hi" },
      stream: true,
      credentials,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.response.status).toBe(404);
    const payload = await result.response.json();
    expect(payload.error.message).toContain("Model not found");
    expect(payload.error.code).toBe("model_not_found");
    expect(checkFallbackError(404, payload.error.message, 0, "codex").shouldFallback).toBe(false);
    expect(checkFallbackError(404, `[404]: ${payload.error.message}`, 0, "codex")).toEqual({
      shouldFallback: false, cooldownMs: 0, requestScoped: true,
    });
    expect(checkFallbackError(404, "Model not found: nope", 0, "openai").shouldFallback).toBe(true);
    // A real plan-gate is still an account cooldown. Unknown names must not use that path.
    expect(checkFallbackError(400, "The model is not supported when using Codex with a ChatGPT account.", 0, "codex").shouldFallback).toBe(true);
    fetchMock.mockRestore();
  });

  it("returns 400 for empty input instead of inventing a user turn", async () => {
    const fetchMock = vi.spyOn(proxyFetchModule, "proxyAwareFetch").mockResolvedValue({ ok: true, status: 200, headers: new Map() });
    const result = await new CodexExecutor().execute({
      model: "gpt-6.2-sol",
      body: { model: "gpt-6.2-sol", input: [] },
      stream: true,
      credentials,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.response.status).toBe(400);
    fetchMock.mockRestore();
  });

  it("still knows the catalog ids the black-box suite calls", () => {
    for (const id of ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-5.6-luna", "gpt-5.6-sol-review", "codex-auto-review", "gpt-6.2-sol[1m]", "gpt-5.6-terra-review", "gpt-reserve", "gpt-daybreak-blue-latest"]) {
      expect(isKnownCodexModel(id)).toBe(true);
    }
    expect(isKnownCodexModel("gpt-6.2-sol(high)")).toBe(true);
    expect(isKnownCodexModel("nope")).toBe(false);
  });
});

describe("Responses stream → chat completions", () => {
  it("puts role on the first chunk and splits usage when include_usage is set", () => {
    const state = { includeUsage: true };
    const chunks = [];
    for (const event of [
      { type: "response.output_text.delta", delta: "Hi" },
      { type: "response.completed", response: { usage: { input_tokens: 12, output_tokens: 2 } } },
    ]) {
      const out = openaiResponsesToOpenAIResponse(event, state);
      if (Array.isArray(out)) chunks.push(...out);
      else if (out) chunks.push(out);
    }
    expect(chunks[0].choices[0].delta.role).toBe("assistant");
    expect(chunks[0].choices[0].delta.content).toBe("Hi");
    const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason);
    expect(finish.usage).toBeUndefined();
    const usage = chunks.find((chunk) => Array.isArray(chunk.choices) && chunk.choices.length === 0);
    expect(usage.usage).toMatchObject({ prompt_tokens: 12, completion_tokens: 2 });
  });

  it("wraps a custom tool call's raw input as JSON arguments", () => {
    const patch = "*** Begin Patch\n+hello\n*** End Patch";
    const state = {};
    const events = [
      { type: "response.output_item.added", item: { id: "ctc_1", type: "custom_tool_call", call_id: "call_patch", name: "ApplyPatch", input: "" } },
      { type: "response.custom_tool_call_input.delta", item_id: "ctc_1", delta: patch },
      { type: "response.output_item.done", item: { id: "ctc_1", type: "custom_tool_call", call_id: "call_patch", name: "ApplyPatch", input: patch } },
    ];
    let args = "";
    for (const event of events) {
      const chunk = openaiResponsesToOpenAIResponse(event, state);
      args += chunk?.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments || "";
    }
    expect(JSON.parse(args)).toEqual({ input: patch });
  });

  it("emits one JSON arguments blob when Codex sends the custom input only on done", () => {
    const state = {};
    const chunk = openaiResponsesToOpenAIResponse({
      type: "response.output_item.done",
      item: { id: "ctc_2", type: "custom_tool_call", call_id: "call_patch", name: "ApplyPatch", input: "line\n\"quoted\"" },
    }, state);
    expect(JSON.parse(chunk.choices[0].delta.tool_calls[0].function.arguments)).toEqual({ input: "line\n\"quoted\"" });
  });

  it("exposes a reasoning summary, and raw reasoning text only when the client asked", () => {
    const summary = openaiResponsesToOpenAIResponse({ type: "response.reasoning_summary_text.delta", delta: "sum" }, {});
    expect(summary.choices[0].delta.reasoning_content).toBe("sum");
    expect(summary.choices[0].delta.role).toBe("assistant");
    expect(openaiResponsesToOpenAIResponse({ type: "response.reasoning_text.delta", delta: "secret" }, {})).toBeNull();
    const asked = openaiResponsesToOpenAIResponse(
      { type: "response.reasoning_text.delta", delta: "more" },
      { exposeReasoning: true },
    );
    expect(asked.choices[0].delta.reasoning_content).toBe("more");
  });

  it("does not repeat the custom-tool JSON prefix when output_item.added is redelivered", () => {
    const state = {};
    const added = { type: "response.output_item.added", item: { id: "ctc_1", type: "custom_tool_call", call_id: "call_patch", name: "ApplyPatch" } };
    const first = openaiResponsesToOpenAIResponse(added, state);
    const again = openaiResponsesToOpenAIResponse(added, state);
    expect(first.choices[0].delta.tool_calls[0].function.arguments).toBe("{\"input\":\"");
    expect(again).toBeNull();
  });

  it("ends a chat stream with [DONE] and does not add the 2000-token usage buffer", async () => {
    const encoder = new TextEncoder();
    const sse = [
      `event: response.output_text.delta`,
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hi" })}`,
      "",
      `event: response.completed`,
      `data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 20, output_tokens: 1 } } })}`,
      "",
    ].join("\n");
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(sse));
        controller.close();
      },
    });
    const out = stream.pipeThrough(createSSETransformStreamWithLogger(
      FORMATS.OPENAI_RESPONSES,
      FORMATS.OPENAI,
      "codex",
      null,
      null,
      "gpt-6.2-sol",
      null,
      { stream_options: { include_usage: true }, messages: [{ role: "user", content: "Hi" }] },
    ));
    const reader = out.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
    const dataLines = text.split("\n").filter((line) => line.startsWith("data: ") && line !== "data: [DONE]");
    const chunks = dataLines.map((line) => JSON.parse(line.slice(6)));
    expect(chunks[0].choices[0].delta.role).toBe("assistant");
    const usageChunk = chunks.find((chunk) => chunk.usage);
    expect(usageChunk.choices).toEqual([]);
    expect(usageChunk.usage.prompt_tokens).toBe(20);
    expect(chunks.filter((chunk) => chunk.choices?.[0]?.finish_reason)[0].usage).toBeUndefined();
  });
});

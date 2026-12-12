import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDisconnectAwareStream, pipeWithDisconnect } from "../../open-sse/utils/streamHandler.js";
import { SSE_HEADERS_CORS } from "../../open-sse/utils/sseConstants.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

vi.mock("@/lib/usageDb.js", () => ({
  saveRequestDetail: async () => {},
  appendRequestLog: async () => {},
}));

const interval = 100;
const frame = ": keep-alive\n\n";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeController() {
  let connected = true;
  const disconnect = () => { connected = false; };
  return {
    isConnected: () => connected,
    handleComplete: disconnect,
    handleError: disconnect,
    handleDisconnect: disconnect,
  };
}

function makeUpstream() {
  let controller;
  const body = new ReadableStream({ start(c) { controller = c; } });
  return {
    body,
    send: (text) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close(),
    fail: () => controller.error(new Error("upstream failure")),
  };
}

function directReader(upstream, controller = makeController(), keepAliveMs = interval, onAbortTerminal = null) {
  return createDisconnectAwareStream({
    readable: upstream.body,
    writable: new WritableStream(),
  }, controller, onAbortTerminal, keepAliveMs).getReader();
}

function pipeReader(upstream, onAbortTerminal = null) {
  return pipeWithDisconnect(new Response(upstream.body), new TransformStream(), makeController(),
    onAbortTerminal, 10000, interval).getReader();
}

function observeRead(reader) {
  const read = {};
  read.promise = reader.read().then((result) => { read.result = result; });
  return read;
}

async function expectIdleFrame(reader) {
  const read = observeRead(reader);
  await vi.advanceTimersByTimeAsync(interval);
  expect(read.result).toEqual({ value: encoder.encode(frame), done: false });
  return read.result.value;
}

async function expectNoTimers() {
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(interval * 2);
  expect(vi.getTimerCount()).toBe(0);
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("downstream SSE keep-alive", () => {
  it("emits during first-token and mid-stream silence", async () => {
    const upstream = makeUpstream();
    const reader = directReader(upstream);
    expect(vi.getTimerCount()).toBe(1);
    await expectIdleFrame(reader);
    upstream.send("data: chunk\n\n");
    expect((await reader.read()).value).toEqual(encoder.encode("data: chunk\n\n"));
    await expectIdleFrame(reader);
    await expectIdleFrame(reader);
    await reader.cancel();
    await expectNoTimers();
  });

  it("resets the idle deadline on every real chunk", async () => {
    const upstream = makeUpstream();
    const reader = directReader(upstream);
    for (let i = 0; i < 3; i++) {
      const read = observeRead(reader);
      await vi.advanceTimersByTimeAsync(interval - 1);
      expect(read.result).toBeUndefined();
      const payload = `data: ${i}\n\n`;
      upstream.send(payload);
      await read.promise;
      expect(read.result.value).toEqual(encoder.encode(payload));
    }
    await expectIdleFrame(reader);
    await reader.cancel();
    await expectNoTimers();
  });

  it("does not queue extra comments while the client is not reading", async () => {
    const upstream = makeUpstream();
    const reader = directReader(upstream);
    await vi.advanceTimersByTimeAsync(interval * 3);
    const first = observeRead(reader);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.result?.value).toEqual(encoder.encode(frame));
    const next = observeRead(reader);
    await vi.advanceTimersByTimeAsync(interval - 1);
    expect(next.result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(next.result.value).toEqual(encoder.encode(frame));
    await reader.cancel();
    await expectNoTimers();
  });

  it("stops the idle timer when disconnected during a pending upstream read", async () => {
    const upstream = makeUpstream();
    const controller = makeController();
    const reader = directReader(upstream, controller);
    const read = observeRead(reader);
    await vi.advanceTimersByTimeAsync(interval - 1);
    controller.handleDisconnect();
    await vi.advanceTimersByTimeAsync(1);
    expect(read.result).toBeUndefined();
    await expectNoTimers();
    await reader.cancel();
    await read.promise;
  });

  it("closes with terminal bytes when pull starts disconnected", async () => {
    const controller = makeController();
    const terminal = encoder.encode("data: [DONE]\n\n");
    controller.handleDisconnect();
    const reader = directReader(makeUpstream(), controller, interval, () => terminal);
    expect(await reader.read()).toEqual({ value: terminal, done: false });
    expect((await reader.read()).done).toBe(true);
    await expectNoTimers();
  });

  it("clears both timers on normal EOF", async () => {
    const upstream = makeUpstream();
    const reader = pipeReader(upstream);
    await expectIdleFrame(reader);
    upstream.close();
    expect((await reader.read()).done).toBe(true);
    await expectNoTimers();
  });

  it("clears both timers on reader cancellation", async () => {
    const reader = pipeReader(makeUpstream());
    await expectIdleFrame(reader);
    await reader.cancel();
    await expectNoTimers();
  });

  it("clears both timers on upstream error and delivers the terminal bytes", async () => {
    const upstream = makeUpstream();
    const terminal = encoder.encode('event: response.failed\ndata: {}\n\n');
    const reader = pipeReader(upstream, () => terminal);
    await expectIdleFrame(reader);
    upstream.fail();
    expect(await reader.read()).toEqual({ value: terminal, done: false });
    expect((await reader.read()).done).toBe(true);
    await expectNoTimers();
  });

  it("does not arm an idle timer when disabled", async () => {
    const upstream = makeUpstream();
    const reader = directReader(upstream, makeController(), 0);
    const read = observeRead(reader);
    await expectNoTimers();
    expect(read.result).toBeUndefined();
    upstream.close();
    await read.promise;
    expect(read.result.done).toBe(true);
  });
});

function parseSse(text) {
  return text.split(/\r?\n\r?\n/).flatMap((block) => {
    const lines = block.split(/\r?\n/).filter((line) => !line.startsWith(":"));
    const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, ""));
    const event = lines.find((line) => line.startsWith("event:"))?.slice(6).replace(/^ /, "") || "message";
    return data.length ? [{ event, data: data.join("\n") }] : [];
  });
}

it.each([
  ["OpenAI chat completions", [
    'data: {"choices":[{"delta":{"reasoning_content":"réflexion"}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"lookup","arguments":"{}"}}]}}]}\n\n',
    "data: [DONE]\n\n",
  ]],
  ["OpenAI Responses", [
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"你好"}\n\n',
    'event: response.completed\ndata: {"type":"response.completed"}\n\n',
  ]],
  ["Anthropic Messages", [
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"café"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ]],
])("preserves %s bytes and parsed events with interleaved comments", async (_format, chunks) => {
  const upstream = makeUpstream();
  const reader = pipeReader(upstream);
  const output = [];
  for (const chunk of chunks) {
    output.push(await expectIdleFrame(reader));
    upstream.send(chunk);
    output.push((await reader.read()).value);
  }
  upstream.close();
  expect((await reader.read()).done).toBe(true);
  const forwarded = output.filter((bytes) => decoder.decode(bytes) !== frame);
  expect(Buffer.concat(forwarded)).toEqual(Buffer.from(chunks.join("")));
  expect(parseSse(decoder.decode(Buffer.concat(output)))).toEqual(parseSse(chunks.join("")));
  await expectNoTimers();
});

it.each([[undefined, 15000], ["", 15000], ["0", 0], ["-5", 0], ["abc", 15000], ["2500", 2500]])(
  "parses SSE_KEEPALIVE_INTERVAL_MS=%s as %i",
  async (env, expected) => {
    vi.stubEnv("SSE_KEEPALIVE_INTERVAL_MS", env);
    vi.resetModules();
    const { SSE_KEEPALIVE_INTERVAL_MS } = await import("../../open-sse/config/runtimeConfig.js");
    expect(SSE_KEEPALIVE_INTERVAL_MS).toBe(expected);
  },
);

describe("streaming response", () => {
  async function handle(providerResponse, provider = "openai", format = FORMATS.OPENAI) {
    vi.stubEnv("SSE_KEEPALIVE_INTERVAL_MS", String(interval));
    vi.resetModules();
    const { handleStreamingResponse } = await import("../../open-sse/handlers/chatCore/streamingHandler.js");
    vi.clearAllTimers(); // Discard module-level cache cleanup timers before handling the request.
    return handleStreamingResponse({
      providerResponse, provider, model: "test", sourceFormat: format, targetFormat: format,
      body: {}, stream: true, requestStartTime: Date.now(), streamController: makeController(),
      log: { errorLine() {} },
    });
  }

  it("sets shared SSE anti-buffering headers", () => {
    expect(SSE_HEADERS_CORS).toMatchObject({
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });
  });

  it("returns an idle SSE response with status 200 and anti-buffering headers", async () => {
    const upstream = makeUpstream();
    const { success, response } = await handle(new Response(upstream.body, {
      headers: { "Content-Type": "text/event-stream" },
    }));
    const reader = response.body.getReader();
    expect(success).toBe(true);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    expect(response.headers.get("Cache-Control")).toBe("no-cache, no-transform");
    expect(response.headers.get("X-Accel-Buffering")).toBe("no");
    await expectIdleFrame(reader);
    await reader.cancel();
    await expectNoTimers();
  });

  it("does not send SSE comments to a native Ollama NDJSON client", async () => {
    const upstream = makeUpstream();
    const { success, response } = await handle(new Response(upstream.body, {
      headers: { "Content-Type": "application/x-ndjson" },
    }), "ollama", FORMATS.OLLAMA);
    expect(success).toBe(true);
    const reader = response.body.getReader();
    const read = observeRead(reader);
    await vi.advanceTimersByTimeAsync(interval * 2);
    expect(read.result).toBeUndefined();
    await reader.cancel();
    await read.promise;
    await expectNoTimers();
  });

  it("returns an upstream HTML failure as JSON with its original status", async () => {
    const { success, response } = await handle(new Response("<title>Bad Gateway</title>", {
      status: 502,
      headers: { "Content-Type": "text/html" },
    }));
    expect(success).toBe(false);
    expect(response.status).toBe(502);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(response.headers.has("X-Accel-Buffering")).toBe(false);
    expect(await response.text()).toBe('{"error":{"message":"[502]: Bad Gateway"}}');
    await expectNoTimers();
  });
});

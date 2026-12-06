# Codex (`cx/`) and Cursor

Codex models (`cx/gpt-6.2-sol` and the rest of the `cx` catalog) talk to the ChatGPT Codex backend. That backend speaks the **OpenAI Responses API**, not Chat Completions. 9router translates every client format (Chat Completions, Responses, Anthropic Messages) into that wire and back.

Cursor's custom OpenAI base URL posts a Responses-shaped body (`input`, flat tools, `custom` tools such as ApplyPatch, `reasoning`, `include`) at `/v1/chat/completions`. That body is accepted. The reply is Chat Completions chunks, because that is the URL Cursor called. Point Cursor at the gateway base URL and pick a `cx/…` model.

## Parameters Codex accepts

| Client field | Sent upstream | Notes |
|---|---|---|
| `max_tokens`, `max_completion_tokens` | `max_output_tokens` | This is the cap Codex enforces. |
| `tool_choice` `auto` / `none` / `required` | same string | |
| `tool_choice: { type: "function", function: { name } }` | `{ type: "function", name }` | A name that is not in `tools` is dropped. |
| `parallel_tool_calls` | passed through | Lite models (`gpt-6.2-sol` and the other `responsesLite` ids) default to `false` when the client omits it. `true` is sent when the client sets it. |
| `response_format: { type: "json_schema", json_schema }` | `text.format` (`type: "json_schema"`, plus `name` / `schema` / `strict`) | Without this mapping the model answers in prose. |
| `response_format: { type: "json_object" }` | `text.format: { type: "json_object" }` | |
| `reasoning_effort`, `reasoning.effort` | `reasoning.effort` | Unknown levels are clamped to a level the model lists. `summary: "auto"` is set when the client asked for reasoning, so a summary can come back. |
| `reasoning` summary text | `delta.reasoning_content` on chat streams, `message.reasoning_content` on non-stream chat | The user-facing summary is always passed through. Raw `reasoning_text` is included only when the client set `reasoning_effort`, `reasoning`, or an `include` entry that mentions reasoning. |

## Parameters Codex does not accept

These are removed before the request is sent. They used to be ignored with a 200, which looked like the model had disregarded `max_tokens`. They are not sent, on purpose:

`temperature`, `top_p`, `seed`, `stop`, `n`, `frequency_penalty`, `presence_penalty`, `logprobs`, `top_logprobs`, `user`, `metadata`, `stream_options`, `prompt_cache_retention`, `safety_identifier`, `previous_response_id`.

`stream` is forced on. Codex only streams; a non-streaming client still gets one JSON body after the stream is assembled.

## Streaming chat completions

A `/v1/chat/completions` stream from Codex:

- The first chunk includes `delta.role: "assistant"`.
- The stream ends with `data: [DONE]`.
- When `stream_options.include_usage` is true, usage is its own chunk with `choices: []`, after the finish chunk. It is not attached to the last content chunk.
- Prompt tokens are the counts Codex reported. The extra 2000-token buffer that other providers add on streams is not added here, so a streaming call and the same call with `stream: false` report the same prompt size.

## Default instructions

If the client sends no system message and no `instructions`, the Codex CLI identity prompt (`CODEX_DEFAULT_INSTRUCTIONS`) is injected. That prompt is about 2.5k tokens and shows up in `input_tokens` on both streaming and non-streaming calls. A client system / developer message replaces it. Lite models carry those instructions as a developer message in `input` instead of the top-level `instructions` field; they still count as input tokens.

## Unknown models and bad requests

`cx/nope` (anything that is not in the Codex catalog, after a thinking suffix like `(high)` or `-high` is stripped) returns **404** `model_not_found` and does **not** put the connection in cooldown. A plan-gated Codex error (`model is not supported when using codex with a chatgpt account`) is still an account cooldown — that one is not a typo.

`messages: []` and a role other than `system` / `developer` / `user` / `assistant` / `tool` / `function` return **400**. They are not turned into a fake user turn.

## Custom / freeform tools (Cursor ApplyPatch)

Responses `custom` tools have a raw-text `input`, not a JSON schema. On the way back to Chat Completions that text is wrapped as JSON arguments `{"input":"<raw>"}`, including across streamed deltas, so `JSON.parse` succeeds. A later chat turn that sends that tool call back is unwrapped into a `custom_tool_call` with the original raw input. A `/v1/responses` client still sees `custom_tool_call.input` as the raw text.

## What not to do in Custom routing

Built-in `cx/` already does this translation. A body-transform script on the Codex provider is not required for `tool_choice`, `parallel_tool_calls`, `text.format`, or `max_output_tokens`. Custom routing (header rules, body rules, the advanced transform) still applies only to `openai-compatible-*` and `anthropic-compatible-*` nodes. Use it there when a private gateway needs a field the stock translator does not know about — not to reimplement the Codex mapping above.

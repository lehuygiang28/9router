/**
 * Chat Completions ↔ Responses field mapping shared by the translator and the
 * Codex executor. Codex's native wire is the Responses API; these helpers are
 * the place chat-only fields become that wire (or a client error).
 */
import { ROLE, OPENAI_BLOCK, RESPONSES_ITEM } from "../schema/index.js";

const CHAT_ROLES = new Set([ROLE.SYSTEM, ROLE.USER, ROLE.ASSISTANT, ROLE.TOOL, ROLE.DEVELOPER, "function"]);

export function clientRequestError(message, status = 400) {
  return { _clientError: { status, message } };
}

function invalidRole(role) {
  return `Invalid message role: ${role === undefined ? "(missing)" : String(role)}`;
}

/** Non-empty Responses `input` (array or string). An empty array or blank string is absent. */
export function hasUsableResponsesInput(body) {
  const input = body?.input;
  if (Array.isArray(input)) return input.length > 0;
  if (typeof input === "string") return input.trim() !== "";
  return false;
}

/**
 * Reject empty conversations and unknown roles before a placeholder user turn
 * can turn them into a 200. Returns an error string, or null when the body is usable.
 * A Responses `input` is enough on its own (Cursor posts that shape to /v1/chat/completions).
 * An empty `input` next to a non-empty `messages` array is ignored — some clients send both.
 */
export function validateChatOrResponsesBody(body) {
  if (!body || typeof body !== "object") return "Request body must be an object";

  const usableInput = hasUsableResponsesInput(body);
  const hasMessages = Array.isArray(body.messages) && body.messages.length > 0;
  if (Array.isArray(body.messages)) {
    if (body.messages.length === 0 && !usableInput) return "messages must not be empty";
    for (const msg of body.messages) {
      if (!msg || typeof msg !== "object") return "each message must be an object";
      if (!CHAT_ROLES.has(msg.role)) return invalidRole(msg.role);
    }
  } else if (body.messages !== undefined && !usableInput) {
    return "messages must be an array";
  }

  if (Array.isArray(body.input)) {
    if (body.input.length === 0 && !hasMessages) return "input must not be empty";
    for (const item of body.input) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const isMessage = !item.type || item.type === RESPONSES_ITEM.MESSAGE;
      if (isMessage && !CHAT_ROLES.has(item.role)) return invalidRole(item.role);
    }
  } else if (typeof body.input === "string" && body.input.trim() === "" && !hasMessages) {
    return "input must not be empty";
  }

  return null;
}

/**
 * Chat tool_choice uses a nested function name. Responses uses a flat name.
 * Strings (auto / none / required) pass through.
 */
const TOOL_NAME_MAX = 128;

export function toResponsesToolChoice(choice) {
  if (choice == null) return undefined;
  if (typeof choice === "string") return choice;
  if (typeof choice !== "object" || Array.isArray(choice)) return undefined;
  if (choice.type === "function" || choice.type === "custom") {
    const name = typeof choice.name === "string" ? choice.name : choice.function?.name;
    if (typeof name !== "string" || !name.trim()) return undefined;
    // Match normalizeCodexTools, which clips declared names at 128. A longer
    // choice would no longer match the declaration and get dropped.
    return { type: choice.type, name: name.trim().slice(0, TOOL_NAME_MAX) };
  }
  return choice;
}

/** Names a named tool_choice can refer to, after the same 128-char clip. Null when tools were not sent. */
export function declaredToolNames(tools) {
  if (!Array.isArray(tools)) return null;
  const names = new Set();
  const add = (raw) => {
    if (typeof raw === "string" && raw.trim()) names.add(raw.trim().slice(0, TOOL_NAME_MAX));
  };
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    add(tool.name);
    add(tool.function?.name);
    if (tool.type === "namespace" && Array.isArray(tool.tools)) {
      for (const nested of tool.tools) add(nested?.name);
    }
  }
  return names;
}

/**
 * Chat `response_format` → Responses `text.format`.
 * json_schema must be nested under text.format or Codex ignores it and answers in prose.
 * Leaves an existing text.format alone.
 */
export function applyResponsesTextFormat(result, body) {
  if (!result || typeof result !== "object") return result;
  if (result.text?.format) {
    delete result.response_format;
    return result;
  }
  const format = body?.response_format;
  if (!format || typeof format !== "object") return result;
  if (format.type === "json_schema" && format.json_schema && typeof format.json_schema === "object") {
    const spec = format.json_schema;
    const next = { type: "json_schema" };
    if (typeof spec.name === "string" && spec.name) next.name = spec.name;
    if (spec.schema && typeof spec.schema === "object") next.schema = spec.schema;
    if (typeof spec.strict === "boolean") next.strict = spec.strict;
    if (typeof spec.description === "string") next.description = spec.description;
    result.text = { ...(result.text || {}), format: next };
  } else if (format.type === "json_object" || format.type === "text") {
    result.text = { ...(result.text || {}), format: { type: format.type } };
  }
  delete result.response_format;
  return result;
}

export function customToolNamesFromTools(tools) {
  const names = new Set();
  if (!Array.isArray(tools)) return names;
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    if (tool.type === "custom" && typeof tool.name === "string" && tool.name.trim()) names.add(tool.name.trim());
    if (tool.type === OPENAI_BLOCK.FUNCTION && tool.function?.type === "custom" && typeof tool.function.name === "string") {
      names.add(tool.function.name.trim());
    }
  }
  return names;
}

/**
 * Unwrap the chat `{"input": raw}` wrapper back into a custom tool's freeform input.
 * Only a string `input` is unwrapped (ApplyPatch and other freeform tools). A
 * non-string `input` stays the raw arguments text — object-shaped custom inputs
 * are out of scope.
 */
export function customToolInputFromArguments(value) {
  const text = typeof value === "string" ? value : value == null ? "" : JSON.stringify(value);
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && typeof parsed.input === "string") return parsed.input;
  } catch { /* raw freeform input already */ }
  return text;
}

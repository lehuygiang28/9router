import { injectCustomPrompt } from "./customPrompt.js";
import { resolveProviderAlias } from "../services/model.js";
import { stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";
import { FORMATS } from "../translator/formats.js";
import { ROLE } from "../translator/schema/roles.js";
import { RESPONSES_ITEM } from "../translator/schema/blocks.js";

const SCOPED_MESSAGE_ROLES = new Set(["system", "developer", "user", "assistant"]);

function normalizeScopedMessageList(value) {
  if (value === undefined || value === null) return [];
  if (typeof value === "string") {
    const t = value.trim();
    return t ? [{ role: "system", content: t }] : [];
  }
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const content = typeof item.content === "string" ? item.content.trim() : "";
    if (!content) continue;
    const roleRaw = item.role === undefined || item.role === null ? "system" : String(item.role).trim().toLowerCase();
    const role = SCOPED_MESSAGE_ROLES.has(roleRaw) ? roleRaw : "system";
    out.push({ role, content });
  }
  return out;
}

function cloneTextBlocks(arr) {
  if (!Array.isArray(arr)) return arr;
  return arr.map((part) => (part && typeof part === "object" ? { ...part } : part));
}

function cloneChatMessage(msg) {
  if (!msg || typeof msg !== "object") return msg;
  const copy = { ...msg };
  if (Array.isArray(copy.content)) copy.content = cloneTextBlocks(copy.content);
  return copy;
}

function cloneGeminiContents(contents) {
  if (!Array.isArray(contents)) return contents;
  return contents.map((turn) => {
    if (!turn || typeof turn !== "object") return turn;
    const copy = { ...turn };
    if (Array.isArray(turn.parts)) copy.parts = cloneTextBlocks(turn.parts);
    return copy;
  });
}

function cloneKiroConversationState(cs) {
  if (!cs || typeof cs !== "object") return cs;
  const out = { ...cs };
  if (Array.isArray(cs.history)) {
    out.history = cs.history.map((item) => {
      if (!item || typeof item !== "object") return item;
      const row = { ...item };
      if (row.userInputMessage && typeof row.userInputMessage === "object") {
        row.userInputMessage = { ...row.userInputMessage };
      }
      if (row.assistantResponseMessage && typeof row.assistantResponseMessage === "object") {
        row.assistantResponseMessage = { ...row.assistantResponseMessage };
      }
      return row;
    });
  }
  if (cs.currentMessage && typeof cs.currentMessage === "object") {
    out.currentMessage = { ...cs.currentMessage };
    if (out.currentMessage.userInputMessage && typeof out.currentMessage.userInputMessage === "object") {
      out.currentMessage.userInputMessage = { ...out.currentMessage.userInputMessage };
    }
  }
  return out;
}

export function cloneBodyForScopedInjection(body) {
  if (!body || typeof body !== "object") return body;
  const out = { ...body };

  if (Array.isArray(body.messages)) out.messages = body.messages.map(cloneChatMessage);
  if (Array.isArray(body.input)) {
    out.input = body.input.map((item) => {
      if (!item || typeof item !== "object") return item;
      const copy = { ...item };
      if (Array.isArray(copy.content)) copy.content = cloneTextBlocks(copy.content);
      return copy;
    });
  }
  if (Array.isArray(body.contents)) out.contents = cloneGeminiContents(body.contents);
  if (typeof body.instructions === "string") out.instructions = body.instructions;
  if (typeof body.system === "string") out.system = body.system;
  else if (Array.isArray(body.system)) out.system = cloneTextBlocks(body.system);

  if (body.systemInstruction && typeof body.systemInstruction === "object") {
    const si = { ...body.systemInstruction };
    if (Array.isArray(body.systemInstruction.parts)) si.parts = cloneTextBlocks(body.systemInstruction.parts);
    out.systemInstruction = si;
  }
  if (body.system_instruction && typeof body.system_instruction === "object") {
    const si = { ...body.system_instruction };
    if (Array.isArray(body.system_instruction.parts)) si.parts = cloneTextBlocks(body.system_instruction.parts);
    out.system_instruction = si;
  }
  if (body.request && typeof body.request === "object") {
    out.request = { ...body.request };
    const req = body.request;
    const reqOut = out.request;
    if (Array.isArray(req.contents)) reqOut.contents = cloneGeminiContents(req.contents);
    if (req.systemInstruction && typeof req.systemInstruction === "object") {
      const si = { ...req.systemInstruction };
      if (Array.isArray(req.systemInstruction.parts)) si.parts = cloneTextBlocks(req.systemInstruction.parts);
      reqOut.systemInstruction = si;
    }
    if (req.system_instruction && typeof req.system_instruction === "object") {
      const si = { ...req.system_instruction };
      if (Array.isArray(req.system_instruction.parts)) si.parts = cloneTextBlocks(req.system_instruction.parts);
      reqOut.system_instruction = si;
    }
  }
  if (body.conversationState && typeof body.conversationState === "object") {
    out.conversationState = cloneKiroConversationState(body.conversationState);
  }
  return out;
}

function scopeMessages(entry) {
  return normalizeScopedMessageList(entry);
}

function pushScopeMessages(out, entry) {
  for (const msg of scopeMessages(entry)) out.push(msg);
}

export function resolveScopedPromptMessages(scopedPrompts, { providerId, modelId, comboChain }) {
  if (!scopedPrompts || typeof scopedPrompts !== "object") return [];
  const out = [];
  const combos = scopedPrompts.combos || {};
  for (const comboId of Array.isArray(comboChain) ? comboChain : []) {
    pushScopeMessages(out, combos[comboId]);
  }

  const canonical = resolveProviderAlias(providerId);
  pushScopeMessages(out, (scopedPrompts.providers || {})[canonical] ?? (scopedPrompts.providers || {})[providerId]);

  const baseModel = stripThinkingSuffix(modelId);
  const modelMap = (scopedPrompts.models || {})[canonical] ?? (scopedPrompts.models || {})[providerId];
  if (modelMap && typeof modelMap === "object") {
    pushScopeMessages(out, modelMap[baseModel] ?? modelMap[modelId]);
  }
  return out;
}

/** @deprecated use resolveScopedPromptMessages */
export function resolveScopedPromptTexts(scopedPrompts, context) {
  return resolveScopedPromptMessages(scopedPrompts, context)
    .filter((m) => m.role === "system")
    .map((m) => m.content);
}

function contentToString(content) {
  if (typeof content === "string") return content;
  return "";
}

function messagesHasRoleContent(arr, role, text) {
  if (!Array.isArray(arr)) return false;
  return arr.some((m) => m && m.role === role && contentToString(m.content) === text);
}

function leadingSystemDeveloperEnd(messages) {
  if (!Array.isArray(messages)) return 0;
  let i = 0;
  while (i < messages.length && messages[i] && (messages[i].role === ROLE.SYSTEM || messages[i].role === ROLE.DEVELOPER)) i += 1;
  return i;
}

function nextChatInsertAt(messages, state) {
  if (state.chatPrimingAt === undefined) state.chatPrimingAt = leadingSystemDeveloperEnd(messages);
  const at = state.chatPrimingAt;
  state.chatPrimingAt += 1;
  return at;
}

function injectDeveloperOpenAiMessages(body, text, state) {
  const messages = body.messages;
  if (!Array.isArray(messages)) return false;
  if (messagesHasRoleContent(messages, ROLE.DEVELOPER, text)) return false;
  const idx = nextChatInsertAt(messages, state);
  messages.splice(idx, 0, { role: ROLE.DEVELOPER, content: text });
  return true;
}

function injectPrimingOpenAiMessages(body, role, text, state) {
  const messages = body.messages;
  if (!Array.isArray(messages)) return false;
  if (messagesHasRoleContent(messages, role, text)) return false;
  const idx = nextChatInsertAt(messages, state);
  messages.splice(idx, 0, { role, content: text });
  return true;
}

function leadingResponsesSystemEnd(input) {
  if (!Array.isArray(input)) return 0;
  let i = 0;
  while (i < input.length) {
    const item = input[i];
    if (!item || item.type !== RESPONSES_ITEM.MESSAGE) break;
    if (item.role !== ROLE.SYSTEM && item.role !== ROLE.DEVELOPER) break;
    i += 1;
  }
  return i;
}

function responsesMessageHasRoleText(input, role, text) {
  if (!Array.isArray(input)) return false;
  return input.some((item) => {
    if (!item || item.type !== RESPONSES_ITEM.MESSAGE || item.role !== role) return false;
    const c = item.content;
    if (typeof c === "string") return c === text;
    if (Array.isArray(c)) return c.some((part) => part && part.text === text);
    return false;
  });
}

function nextResponsesInsertAt(input, state) {
  if (state.responsesPrimingAt === undefined) state.responsesPrimingAt = leadingResponsesSystemEnd(input);
  const at = state.responsesPrimingAt;
  state.responsesPrimingAt += 1;
  return at;
}

function injectDeveloperResponses(body, text, state) {
  const input = body.input;
  if (!Array.isArray(input)) return false;
  if (responsesMessageHasRoleText(input, ROLE.DEVELOPER, text)) return false;
  const idx = nextResponsesInsertAt(input, state);
  input.splice(idx, 0, {
    type: RESPONSES_ITEM.MESSAGE,
    role: ROLE.DEVELOPER,
    content: [{ type: RESPONSES_ITEM.INPUT_TEXT, text }],
  });
  return true;
}

function injectPrimingResponses(body, role, text, state) {
  const input = body.input;
  if (!Array.isArray(input)) return false;
  if (responsesMessageHasRoleText(input, role, text)) return false;
  const idx = nextResponsesInsertAt(input, state);
  const contentType = role === ROLE.ASSISTANT ? RESPONSES_ITEM.OUTPUT_TEXT : RESPONSES_ITEM.INPUT_TEXT;
  input.splice(idx, 0, {
    type: RESPONSES_ITEM.MESSAGE,
    role,
    content: [{ type: contentType, text }],
  });
  return true;
}

function geminiTarget(body) {
  if (body.request && typeof body.request === "object") return body.request;
  return body;
}

function injectPrimingGemini(target, role, text, state) {
  const geminiRole = role === ROLE.ASSISTANT ? "model" : "user";
  const turn = { role: geminiRole, parts: [{ text }] };
  if (!Array.isArray(target.contents)) target.contents = [];
  const dup = target.contents.some((c) => c?.role === geminiRole && c.parts?.[0]?.text === text);
  if (dup) return false;
  const idx = state.geminiPrimingAt;
  target.contents.splice(idx, 0, turn);
  state.geminiPrimingAt += 1;
  return true;
}

const GEMINI_SYSTEM_FORMATS = new Set([
  FORMATS.GEMINI,
  FORMATS.GEMINI_CLI,
  FORMATS.VERTEX,
  FORMATS.ANTIGRAVITY,
]);

function developerUsesDedicatedChannel(format) {
  if (format === FORMATS.CLAUDE || format === FORMATS.KIRO || GEMINI_SYSTEM_FORMATS.has(format)) return false;
  if (format === FORMATS.OPENAI_RESPONSES) return true;
  return format === FORMATS.OPENAI;
}

function scopedEntryRole(msg) {
  if (msg?.role === undefined || msg?.role === null) return "system";
  return String(msg.role).trim().toLowerCase();
}

function injectScopedMessage(body, format, { role, content }, state) {
  const text = typeof content === "string" ? content.trim() : "";
  if (!text) return false;
  const r = role === "developer" ? ROLE.DEVELOPER
    : role === "user" ? ROLE.USER
      : role === "assistant" ? ROLE.ASSISTANT
        : ROLE.SYSTEM;

  if (r === ROLE.SYSTEM) {
    return injectCustomPrompt(body, format, text);
  }

  if (r === ROLE.DEVELOPER) {
    if (!developerUsesDedicatedChannel(format)) {
      return injectCustomPrompt(body, format, text);
    }
    if (format === FORMATS.OPENAI_RESPONSES && Array.isArray(body.input)) {
      return injectDeveloperResponses(body, text, state);
    }
    if (Array.isArray(body.messages)) return injectDeveloperOpenAiMessages(body, text, state);
    if (Array.isArray(body.input)) return injectDeveloperResponses(body, text, state);
    return injectCustomPrompt(body, format, text);
  }

  if (GEMINI_SYSTEM_FORMATS.has(format)) {
    if (r === ROLE.USER || r === ROLE.ASSISTANT) {
      return injectPrimingGemini(geminiTarget(body), r, text, state);
    }
    return injectCustomPrompt(body, format, text);
  }

  if (r === ROLE.USER || r === ROLE.ASSISTANT) {
    if (format === FORMATS.OPENAI_RESPONSES && Array.isArray(body.input)) {
      return injectPrimingResponses(body, r, text, state);
    }
    if (Array.isArray(body.messages)) return injectPrimingOpenAiMessages(body, r, text, state);
    if (Array.isArray(body.input)) return injectPrimingResponses(body, r, text, state);
  }

  return injectCustomPrompt(body, format, text);
}

export function injectScopedPrompts(body, format, scopedPrompts, context) {
  const messages = resolveScopedPromptMessages(scopedPrompts, context);
  if (!messages.length) return { body, applied: 0 };

  let working = cloneBodyForScopedInjection(body);
  const systemMsgs = [];
  const nonSystemMsgs = [];
  for (const msg of messages) {
    if (scopedEntryRole(msg) === "system") systemMsgs.push(msg);
    else nonSystemMsgs.push(msg);
  }

  const state = { chatPrimingAt: undefined, responsesPrimingAt: undefined, geminiPrimingAt: 0 };
  let applied = 0;
  for (const msg of systemMsgs) {
    if (injectScopedMessage(working, format, msg, state)) applied += 1;
  }
  state.chatPrimingAt = undefined;
  state.responsesPrimingAt = undefined;
  state.geminiPrimingAt = 0;
  for (const msg of nonSystemMsgs) {
    if (injectScopedMessage(working, format, msg, state)) applied += 1;
  }
  return { body: working, applied };
}

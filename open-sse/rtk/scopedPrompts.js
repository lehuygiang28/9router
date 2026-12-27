import { injectCustomPrompt } from "./customPrompt.js";
import { resolveProviderAlias } from "../services/model.js";
import { stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";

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

export function resolveScopedPromptTexts(scopedPrompts, { providerId, modelId, comboChain }) {
  if (!scopedPrompts || typeof scopedPrompts !== "object") return [];
  const texts = [];
  const combos = scopedPrompts.combos || {};
  for (const comboId of Array.isArray(comboChain) ? comboChain : []) {
    const t = combos[comboId];
    if (typeof t === "string" && t.trim()) texts.push(t.trim());
  }

  const canonical = resolveProviderAlias(providerId);
  const providerText = (scopedPrompts.providers || {})[canonical]
    ?? (scopedPrompts.providers || {})[providerId];
  if (typeof providerText === "string" && providerText.trim()) texts.push(providerText.trim());

  const baseModel = stripThinkingSuffix(modelId);
  const modelMap = (scopedPrompts.models || {})[canonical]
    ?? (scopedPrompts.models || {})[providerId];
  if (modelMap && typeof modelMap === "object") {
    const modelText = modelMap[baseModel] ?? modelMap[modelId];
    if (typeof modelText === "string" && modelText.trim()) texts.push(modelText.trim());
  }
  return texts;
}

export function injectScopedPrompts(body, format, scopedPrompts, context) {
  const prompts = resolveScopedPromptTexts(scopedPrompts, context);
  if (!prompts.length) return { body, applied: 0 };

  let working = cloneBodyForScopedInjection(body);
  let applied = 0;
  for (const text of prompts) {
    if (injectCustomPrompt(working, format, text)) applied += 1;
  }
  return { body: working, applied };
}
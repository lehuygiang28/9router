import { ROLE } from "../schema/index.js";
import { extractTextContent } from "../formats/gemini.js";

// Mistral chat content part type carrying reasoning (OpenAI-side, not a Claude block).
const MISTRAL_THINKING_PART = "thinking";

// Build OpenAI delta carrying reasoning_content (optional leading assistant role)
export function reasoningDelta(text, withRole = false) {
  return withRole
    ? { role: ROLE.ASSISTANT, reasoning_content: text }
    : { reasoning_content: text };
}

// Lazily add the canonical OpenAI reasoning field when an upstream streams the
// vendor aliases instead: `reasoning` (string) and `reasoning_details[]`
// (OpenRouter-style lanes). Only ever ADDS the field — the aliases stay intact
// for clients that read them — and never touches a delta that already carries
// reasoning_content. Without this, OpenAI-shaped clients see no thinking at all:
// reasoningDelta()/the SSE→JSON aggregator/usage tracking all read
// reasoning_content.
export function liftReasoningAliases(delta) {
  if (!delta || typeof delta !== "object") return delta;
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content) return delta;
  const text = extractReasoningText(delta);
  return text ? { ...delta, reasoning_content: text } : delta;
}

// Extract reasoning text from a streamed OpenAI-compatible delta across vendor shapes:
//   - reasoning_content (GLM, Qwen, DeepSeek, Kimi, Step, Hunyuan)
//   - reasoning (some compat layers)
//   - reasoning_details[] (MiniMax reasoning_split=true): [{ text|content }]
// Returns concatenated reasoning string, or "" when none.
export function extractReasoningText(delta) {
  if (!delta || typeof delta !== "object") return "";
  if (typeof delta.reasoning_content === "string" && delta.reasoning_content) return delta.reasoning_content;
  if (typeof delta.reasoning === "string" && delta.reasoning) return delta.reasoning;
  const details = delta.reasoning_details;
  if (Array.isArray(details)) {
    return details.map((d) => (typeof d === "string" ? d : d?.text || d?.content || "")).join("");
  }
  // Mistral streams thinking chunks inside content, separately from visible text.
  if (Array.isArray(delta.content)) {
    return delta.content.filter(part => part?.type === MISTRAL_THINKING_PART)
      .map(part => extractTextContent(part.thinking)).join("");
  }
  return "";
}

// True when the client asked to see reasoning (effort, a summary, or include).
export function clientRequestedReasoning(body) {
  if (!body || typeof body !== "object") return false;
  if (typeof body.reasoning_effort === "string" && body.reasoning_effort && body.reasoning_effort !== "none") return true;
  const reasoning = body.reasoning;
  if (reasoning && typeof reasoning === "object" && !Array.isArray(reasoning)) {
    if (typeof reasoning.summary === "string" && reasoning.summary && reasoning.summary !== "none") return true;
    if (typeof reasoning.effort === "string" && reasoning.effort && reasoning.effort !== "none") return true;
  }
  if (Array.isArray(body.include) && body.include.some((item) => typeof item === "string" && item.includes("reasoning"))) return true;
  return false;
}

// Summary text is the user-facing reasoning. Raw item content (the chain of
// thought) is included only when the client asked for reasoning.
export function extractResponsesReasoningItem(item, { includeRaw = false } = {}) {
  if (!item || typeof item !== "object" || item.type !== "reasoning") return "";
  const parts = [];
  const take = (list) => {
    if (!Array.isArray(list)) return;
    for (const part of list) {
      const text = typeof part === "string" ? part : part?.text;
      if (typeof text === "string" && text) parts.push(text);
    }
  };
  take(item.summary);
  if (includeRaw) take(item.content);
  return parts.join("\n");
}

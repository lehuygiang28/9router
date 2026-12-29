import { QUOTA_AUTOPING_CONFIG } from "@/shared/constants/config";
import { getModelsByProviderId, PROVIDER_ID_TO_ALIAS } from "open-sse/config/providerModels.js";
import { modelKind, modelQuotaFamily } from "open-sse/providers/models/schema.js";

export const AUTO_PING_PROVIDER_IDS = ["codex", "claude"];

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const DISALLOWED_ID_PATTERNS = [
  /\[1m\]$/i,
  /\[fast\]$/i,
  /\[ultrafast\]$/i,
  /\([^()]+\)\s*$/,
];

/** Runtime defaults (not persisted). */
export function getDefaultAutoPingModel(providerId) {
  const fromConfig = QUOTA_AUTOPING_CONFIG.providers?.[providerId]?.pingModel;
  if (typeof fromConfig === "string" && fromConfig.trim()) return fromConfig.trim();
  if (providerId === "codex") return "gpt-6-luna";
  if (providerId === "claude") return "claude-haiku-5-5";
  return null;
}

export function isAutoPingProviderId(providerId) {
  return typeof providerId === "string" && AUTO_PING_PROVIDER_IDS.includes(providerId);
}

export function isSafeAutoPingKey(id) {
  return typeof id === "string" && id.length > 0 && !UNSAFE_OBJECT_KEYS.has(id);
}

export function hasDisallowedAutoPingModelSuffix(modelId) {
  if (typeof modelId !== "string") return true;
  return DISALLOWED_ID_PATTERNS.some((re) => re.test(modelId));
}

const NON_CHAT_KINDS = new Set(["image", "audio", "stt", "tts", "embedding", "video"]);

export function isEligibleAutoPingRegistryModel(model) {
  if (!model || typeof model !== "object") return false;
  const id = model.id;
  if (typeof id !== "string" || !id.trim()) return false;
  if (hasDisallowedAutoPingModelSuffix(id)) return false;
  if (model.disabled === true) return false;
  const kind = modelKind(model);
  if (kind !== "llm") return false;
  if (NON_CHAT_KINDS.has(kind)) return false;
  if (modelQuotaFamily(model) === "review") return false;
  return true;
}

export function listRegistryChatModels(providerId) {
  return getModelsByProviderId(providerId).filter(isEligibleAutoPingRegistryModel);
}

export function findRegistryChatModel(providerId, modelId) {
  const models = listRegistryChatModels(providerId);
  return models.find((m) => m.id === modelId);
}

export function modelBelongsToProvider(providerId, modelId) {
  return Boolean(findRegistryChatModel(providerId, modelId));
}

/**
 * @param {string} providerId
 * @param {Set<string>|string[]} disabledIds
 */
export function listAutoPingModelOptions(providerId, disabledIds = []) {
  const disabled = disabledIds instanceof Set ? disabledIds : new Set(disabledIds);
  return listRegistryChatModels(providerId)
    .filter((m) => !disabled.has(m.id))
    .map((m) => ({ id: m.id, name: m.name || m.id }));
}

export function getSelectedAutoPingModel(settings, providerId) {
  const raw = settings?.autoPingModels?.[providerId];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

function isEnabledPingModel(providerId, modelId, disabled) {
  return isSafeAutoPingKey(modelId)
    && modelBelongsToProvider(providerId, modelId)
    && !disabled.has(modelId);
}

/** First eligible candidate, else first registry option (both respect disabled list). */
function resolveEligiblePingModel(providerId, candidates, disabled) {
  for (const modelId of candidates) {
    if (modelId && isEnabledPingModel(providerId, modelId, disabled)) return modelId;
  }
  const options = listAutoPingModelOptions(providerId, disabled);
  return options[0]?.id ?? null;
}

/**
 * Resolve model used for the next ping. Logs via optional warn fn when falling back.
 * @returns {{ selected: string|null, effective: string|null, default: string, usedFallback: boolean }}
 */
export function resolveEffectiveAutoPingModel(providerId, settings, options = {}) {
  const warn = options.warn || (() => {});
  const disabledIds = options.disabledIds || [];
  const disabled = disabledIds instanceof Set ? disabledIds : new Set(disabledIds);
  const defaultModel = getDefaultAutoPingModel(providerId);
  const selected = getSelectedAutoPingModel(settings, providerId);

  if (!selected) {
    const effective = resolveEligiblePingModel(providerId, [defaultModel], disabled);
    if (defaultModel && !effective) {
      warn(`[AutoPing] ${providerId}: default auto-ping model "${defaultModel}" is unavailable`);
    } else if (defaultModel && effective !== defaultModel) {
      warn(`[AutoPing] ${providerId}: default auto-ping model "${defaultModel}" is disabled, using "${effective}"`);
    }
    return {
      selected: null,
      effective,
      default: defaultModel,
      usedFallback: Boolean(defaultModel && effective && effective !== defaultModel),
    };
  }

  if (!isSafeAutoPingKey(selected)) {
    warn(`[AutoPing] ${providerId}: invalid saved auto-ping model key, resolving alternate`);
    const effective = resolveEligiblePingModel(providerId, [defaultModel], disabled);
    return { selected, effective, default: defaultModel, usedFallback: true };
  }

  if (!isEnabledPingModel(providerId, selected, disabled)) {
    warn(`[AutoPing] ${providerId}: saved auto-ping model "${selected}" is unavailable, resolving alternate`);
    const effective = resolveEligiblePingModel(providerId, [selected, defaultModel], disabled);
    return { selected, effective, default: defaultModel, usedFallback: true };
  }

  return { selected, effective: selected, default: defaultModel, usedFallback: false };
}

/** @throws {Error & { status?: number }} */
export function assertValidAutoPingPatch(providerId, model, disabledIds = []) {
  if (!isAutoPingProviderId(providerId) || !isSafeAutoPingKey(providerId)) {
    const err = new Error("Unknown provider");
    err.status = 400;
    throw err;
  }

  if (model === undefined) {
    const err = new Error("model is required");
    err.status = 400;
    throw err;
  }

  if (model === null || model === "") return;

  if (typeof model !== "string") {
    const err = new Error("model must be a string");
    err.status = 400;
    throw err;
  }

  const modelId = model.trim();
  if (!modelId) return;

  if (!isSafeAutoPingKey(modelId)) {
    const err = new Error("Invalid model");
    err.status = 400;
    throw err;
  }

  if (hasDisallowedAutoPingModelSuffix(modelId)) {
    const err = new Error("Model variant not allowed for auto-ping");
    err.status = 400;
    throw err;
  }

  for (const other of AUTO_PING_PROVIDER_IDS) {
    if (other === providerId) continue;
    if (modelBelongsToProvider(other, modelId)) {
      const err = new Error("Model belongs to another provider");
      err.status = 400;
      throw err;
    }
  }

  const disabled = disabledIds instanceof Set ? disabledIds : new Set(disabledIds);
  if (disabled.has(modelId)) {
    const err = new Error("Model is disabled");
    err.status = 400;
    throw err;
  }

  if (!modelBelongsToProvider(providerId, modelId)) {
    const err = new Error("Invalid model for provider");
    err.status = 400;
    throw err;
  }
}

export function providerAliasForAutoPing(providerId) {
  return PROVIDER_ID_TO_ALIAS[providerId] || providerId;
}

export function buildAutoPingProviderState(providerId, settings, disabledIds = []) {
  const resolved = resolveEffectiveAutoPingModel(providerId, settings, { disabledIds });
  return {
    selected: resolved.selected,
    effective: resolved.effective,
    default: resolved.default,
    options: listAutoPingModelOptions(providerId, disabledIds),
  };
}
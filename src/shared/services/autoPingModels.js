import { QUOTA_AUTOPING_CONFIG } from "@/shared/constants/config";
import { getModelsByProviderId, PROVIDER_ID_TO_ALIAS } from "open-sse/config/providerModels.js";
import { modelKind, modelQuotaFamily } from "open-sse/providers/models/schema.js";
import { normalizePingSchedule } from "@/shared/services/quotaPingSchedule.js";

export const AUTO_PING_PROVIDER_IDS = ["codex", "claude"];

/** Upstream no longer serves these for tiny Codex pings; registry ids remain for normal chat. */
const AUTO_PING_DENIED_MODEL_IDS = {
  codex: new Set(["gpt-5.6-terra"]),
};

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

export function isAutoPingModelDenied(providerId, modelId) {
  const denied = AUTO_PING_DENIED_MODEL_IDS[providerId];
  return Boolean(denied?.has(modelId));
}

export function isEligibleAutoPingRegistryModel(model, providerId = null) {
  if (!model || typeof model !== "object") return false;
  const id = model.id;
  if (typeof id !== "string" || !id.trim()) return false;
  if (providerId && isAutoPingModelDenied(providerId, id)) return false;
  if (hasDisallowedAutoPingModelSuffix(id)) return false;
  if (model.disabled === true) return false;
  const kind = modelKind(model);
  if (kind !== "llm") return false;
  if (NON_CHAT_KINDS.has(kind)) return false;
  if (modelQuotaFamily(model) === "review") return false;
  return true;
}

export function listRegistryChatModels(providerId) {
  return getModelsByProviderId(providerId).filter((m) => isEligibleAutoPingRegistryModel(m, providerId));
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
    && !isAutoPingModelDenied(providerId, modelId)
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

  if (isAutoPingModelDenied(providerId, modelId)) {
    const err = new Error("Model is not available for auto-ping");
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

const TOKEN_LIKE = /\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/gi;

export function sanitizeAutoPingErrorText(value) {
  if (value === undefined || value === null) return "";
  const text = String(value).replace(TOKEN_LIKE, "[redacted]").trim();
  if (!text) return "";
  return text.slice(0, 120);
}

export function buildAutoPingLastResult({
  at,
  ok,
  model,
  requestedModel,
  fallbackUsed,
  status,
  errorCode,
  errorMessage,
}) {
  return {
    at: at || new Date().toISOString(),
    ok: ok === true,
    model: typeof model === "string" ? model : "",
    requestedModel: typeof requestedModel === "string" ? requestedModel : "",
    fallbackUsed: fallbackUsed === true,
    status: typeof status === "number" && Number.isFinite(status) ? status : null,
    errorCode: sanitizeAutoPingErrorText(errorCode),
    errorMessage: sanitizeAutoPingErrorText(errorMessage),
  };
}

export function normalizeAutoPingLastResult(raw) {
  if (!raw || typeof raw !== "object") return null;
  return buildAutoPingLastResult({
    at: raw.at,
    ok: raw.ok,
    model: raw.model,
    requestedModel: raw.requestedModel,
    fallbackUsed: raw.fallbackUsed,
    status: raw.status,
    errorCode: raw.errorCode,
    errorMessage: raw.errorMessage,
  });
}

function connectionAutoPingState(result) {
  if (!result) return "idle";
  if (result.ok) return result.fallbackUsed ? "fallback" : "ok";
  return "failed";
}

const ROLLUP_RANK = { idle: 0, ok: 1, fallback: 2, failed: 3 };

export function getOptedInAutoPingConnectionIds(providerId, settings) {
  const providerConfig = QUOTA_AUTOPING_CONFIG.providers?.[providerId];
  if (!providerConfig) return new Set();
  const enabledMap = settings?.[providerConfig.settingsKey]?.connections || {};
  const scheduleMap = settings?.[providerConfig.settingsKey]?.schedules || {};
  const ids = new Set();
  for (const [id, on] of Object.entries(enabledMap)) {
    if (on === true) ids.add(id);
  }
  for (const [id, schedule] of Object.entries(scheduleMap)) {
    if (normalizePingSchedule(schedule) !== null) ids.add(id);
  }
  return ids;
}

/** @returns {{ rollup: "ok"|"fallback"|"failed"|"idle", connections: Record<string, object> }} */
export function buildAutoPingProviderStatus(providerId, settings, connections = []) {
  const optedIn = getOptedInAutoPingConnectionIds(providerId, settings);
  const byConnection = {};
  let rollup = "idle";

  for (const conn of connections) {
    if (!optedIn.has(conn.id)) continue;
    const normalized = normalizeAutoPingLastResult(conn.autoPingLastResult);
    const state = connectionAutoPingState(normalized);
    if (normalized) {
      byConnection[conn.id] = {
        name: conn.name || conn.email || conn.displayName || conn.id,
        state,
        ...normalized,
      };
      if (ROLLUP_RANK[state] > ROLLUP_RANK[rollup]) rollup = state;
    }
  }

  if (optedIn.size > 0 && rollup === "idle" && Object.keys(byConnection).length === 0) {
    rollup = "idle";
  }

  return { rollup, connections: byConnection };
}

export function isAutoPingAuthFailure(status) {
  return status === 401 || status === 403;
}

/** Most recent connection row whose `state` equals the rolled-up worst state. */
export function pickAutoPingNoticeConnection(rollup, connectionsMap) {
  if (!connectionsMap || typeof connectionsMap !== "object") return null;
  if (rollup !== "fallback" && rollup !== "failed") return null;
  let best = null;
  let bestAt = Number.NEGATIVE_INFINITY;
  for (const row of Object.values(connectionsMap)) {
    if (!row || row.state !== rollup) continue;
    const atMs = row.at ? new Date(row.at).getTime() : Number.NaN;
    if (!Number.isFinite(atMs)) continue;
    if (atMs >= bestAt) {
      bestAt = atMs;
      best = row;
    }
  }
  return best;
}

export function shouldShowAutoPingResetToDefault({ rollup, selected, defaultModel }) {
  if (rollup === "fallback") return true;
  if (rollup === "failed") {
    const sel = typeof selected === "string" && selected.trim() ? selected.trim() : null;
    return Boolean(sel && defaultModel && sel !== defaultModel);
  }
  return false;
}

export function buildAutoPingProviderPayload(providerId, settings, connections, disabledIds = []) {
  return {
    ...buildAutoPingProviderState(providerId, settings, disabledIds),
    ...buildAutoPingProviderStatus(providerId, settings, connections),
  };
}
// Quota auto-ping scheduler: warms 5h windows by sending tiny opt-in requests right after reset.
import "open-sse/index.js";

import { getSettings, getProviderConnections, updateProviderConnection } from "@/lib/localDb";
import { getClaudeUsage } from "open-sse/services/usage/claude.js";
import { getCodexUsage } from "open-sse/services/usage/codex.js";
import { getExecutor } from "open-sse/executors/index.js";
import { CLAUDE_CLI_SPOOF_HEADERS } from "open-sse/providers/shared.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { refreshAndUpdateCredentials } from "@/app/api/usage/[connectionId]/route.js";
import { QUOTA_AUTOPING_CONFIG } from "@/shared/constants/config";
import { unlockConnectionIfQuotaRecovered } from "@/shared/services/quotaRoutingUnlock.js";
import { getDuePingSlot, normalizePingSchedule } from "@/shared/services/quotaPingSchedule";
import {
  buildAutoPingLastResult,
  getDefaultAutoPingModel,
  isAutoPingAuthFailure,
  providerAliasForAutoPing,
  resolveEffectiveAutoPingModel,
} from "@/shared/services/autoPingModels.js";
import { getDisabledModels } from "@/lib/disabledModelsDb.js";

const C = QUOTA_AUTOPING_CONFIG;
const CLAUDE_PING_URL = "https://api.anthropic.com/v1/messages?beta=true";

const providerHandlers = {
  claude: {
    getUsage: getClaudeUsage,
    sendPing: sendClaudePing,
  },
  codex: {
    getUsage: getCodexUsage,
    sendPing: sendCodexPing,
  },
};

// Survive Next.js hot reload and keep one scheduler per server process.
const g = (global.__quotaAutoPing ??= {
  interval: null,
  running: false,
  resetCache: {},
  failureCache: {},
});

function cacheKey(provider, connectionId) {
  return `${provider}:${connectionId}`;
}

function normalizeResetKey(resetAt) {
  const ms = new Date(resetAt).getTime();
  if (!Number.isFinite(ms)) return resetAt;
  return new Date(Math.floor(ms / 60000) * 60000).toISOString();
}

function getResetDriftMs(previousResetAt, nextResetAt) {
  const previousMs = new Date(previousResetAt).getTime();
  const nextMs = new Date(nextResetAt).getTime();
  if (!Number.isFinite(previousMs) || !Number.isFinite(nextMs)) return 0;
  return nextMs - previousMs;
}

function toFiniteNumber(value, fallback = null) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function isQuotaExhausted(quota) {
  if (!quota || quota.unlimited === true) return false;
  const remaining = toFiniteNumber(quota.remaining);
  if (remaining !== null) return remaining <= 0;

  const used = toFiniteNumber(quota.used);
  const total = toFiniteNumber(quota.total);
  return total !== null && total > 0 && used !== null && used >= total;
}

function wasPingedRecently(connection, intervalMs, nowMs = Date.now()) {
  if (!intervalMs) return false;
  const lastPingAtMs = new Date(connection.lastPingAt).getTime();
  return Number.isFinite(lastPingAtMs) && nowMs - lastPingAtMs < intervalMs;
}

function isBlockingQuotaName(name, sessionKey) {
  if (name === sessionKey) return false;
  return !String(name).toLowerCase().includes("session");
}

function hasExhaustedBlockingQuota(quotas, sessionKey) {
  return Object.entries(quotas || {}).some(([name, quota]) => isBlockingQuotaName(name, sessionKey) && isQuotaExhausted(quota));
}

function shouldPingForReset(providerConfig, cachedReset, resetAt, now) {
  if (providerConfig.pingWhenResetAtSlides) {
    return Boolean(cachedReset) && getResetDriftMs(cachedReset, resetAt) >= (providerConfig.resetAtDriftMs || 0);
  }

  const resetMs = new Date(resetAt).getTime();
  return Number.isFinite(resetMs) && now >= resetMs - C.pingLeadMs;
}

function getConnectionSchedule(settings, providerConfig, connectionId) {
  const schedules = settings?.[providerConfig.settingsKey]?.schedules || {};
  return normalizePingSchedule(schedules[connectionId]);
}

function buildProxyOptions(cfg) {
  return {
    connectionProxyEnabled: cfg.connectionProxyEnabled === true,
    connectionProxyUrl: cfg.connectionProxyUrl || "",
    connectionNoProxy: cfg.connectionNoProxy || "",
    vercelRelayUrl: cfg.vercelRelayUrl || "",
    strictProxy: false,
  };
}

function shortUpstreamErrorSnippet(body) {
  if (!body || typeof body !== "object") return "upstream_error";
  const err = body.error && typeof body.error === "object" ? body.error : body;
  const code = err.code || err.type;
  if (typeof code === "string" && code.trim()) return code.trim().slice(0, 120);
  const message = err.message;
  if (typeof message === "string" && message.trim()) return message.trim().slice(0, 120);
  return "upstream_error";
}

async function readHttpErrorSnippet(response) {
  const status = response?.status ?? 0;
  try {
    if (typeof response?.json === "function") {
      const body = await response.json();
      return { status, snippet: shortUpstreamErrorSnippet(body) };
    }
    if (typeof response?.text === "function") {
      const text = await response.text();
      try {
        return { status, snippet: shortUpstreamErrorSnippet(JSON.parse(text)) };
      } catch {
        return { status, snippet: "upstream_error" };
      }
    }
  } catch {
    /* noop */
  }
  return { status, snippet: "upstream_error" };
}

async function sendClaudePing(connection, providerConfig, proxyOptions, deps, providerId) {
  const model = providerConfig.pingModel;
  const res = await deps.proxyAwareFetch(CLAUDE_PING_URL, {
    method: "POST",
    headers: {
      ...CLAUDE_CLI_SPOOF_HEADERS,
      "Authorization": `Bearer ${connection.accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      max_tokens: providerConfig.pingMaxTokens,
      messages: [{ role: "user", content: providerConfig.pingText }],
    }),
  }, proxyOptions);
  if (!res.ok) {
    const { status, snippet } = await readHttpErrorSnippet(res);
    console.warn(`[AutoPing] ${providerId}:${connection.id}: ping failed model=${model} status=${status} ${snippet}`);
    return {
      ok: false,
      status,
      errorCode: snippet,
      errorMessage: snippet,
      authFailure: isAutoPingAuthFailure(status),
    };
  }
  return { ok: true, status: 200 };
}

function buildCodexPingInput(text) {
  return [{
    type: "message",
    role: "user",
    content: [{ type: "input_text", text }],
  }];
}

function extractCodexSseError(payload, eventType) {
  if (!payload || typeof payload !== "object") return null;
  if (eventType === "response.failed") return payload.response?.error || payload.error || payload;
  if (eventType === "error" || payload.type === "error") return payload.error || payload;
  return payload.error || null;
}

function codexSseErrorSnippet(errorBody) {
  if (!errorBody) return "sse_error";
  return shortUpstreamErrorSnippet(
    typeof errorBody === "object" ? { error: errorBody } : { error: { message: String(errorBody) } },
  );
}

function classifyCodexPingSseFrame(frame) {
  const lines = frame.split("\n");
  const dataLines = lines.filter((line) => line.startsWith("data:"));
  if (!dataLines.length) return { ok: true };
  const data = dataLines.map((line) => line.slice(5).trimStart()).join("\n");
  if (!data.trim()) return { ok: true };
  let payload;
  try {
    payload = JSON.parse(data);
  } catch {
    return { ok: true };
  }
  const eventType = lines.find((line) => line.startsWith("event:"))?.slice(6).trim() || payload?.type || "";
  const errorBody = extractCodexSseError(payload, eventType);
  if (errorBody || eventType === "error" || eventType === "response.failed") {
    return { ok: false, snippet: codexSseErrorSnippet(errorBody) };
  }
  return { ok: true };
}

async function drainCodexPingStream(response) {
  const reader = response?.body?.getReader?.();
  if (!reader) {
    if (typeof response?.text === "function") {
      const text = await response.text();
      if (!text) return { ok: true };
      const frames = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n\n");
      for (const frame of frames) {
        const verdict = classifyCodexPingSseFrame(frame);
        if (!verdict.ok) return verdict;
      }
      return { ok: true };
    }
    return { ok: true };
  }

  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const parts = pending.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n\n");
      pending = parts.pop() || "";
      for (const frame of parts) {
        const verdict = classifyCodexPingSseFrame(frame);
        if (!verdict.ok) {
          try { await reader.cancel(); } catch { /* noop */ }
          return verdict;
        }
      }
    }
    if (pending.trim()) {
      const verdict = classifyCodexPingSseFrame(pending);
      if (!verdict.ok) return verdict;
    }
    return { ok: true };
  } finally {
    reader.releaseLock?.();
  }
}

async function sendCodexPing(connection, providerConfig, proxyOptions, deps, providerId) {
  const model = providerConfig.pingModel;
  const executor = deps.getExecutor("codex");
  const { response } = await executor.execute({
    model,
    stream: true,
    credentials: {
      accessToken: connection.accessToken,
      connectionId: connection.id,
      providerSpecificData: connection.providerSpecificData,
    },
    proxyOptions,
    log: console,
    body: {
      model,
      input: buildCodexPingInput(providerConfig.pingText),
      instructions: providerConfig.pingInstructions,
      reasoning: providerConfig.pingReasoningEffort
        ? { effort: providerConfig.pingReasoningEffort, summary: "auto" }
        : undefined,
      store: false,
      stream: true,
    },
  });
  if (!response.ok) {
    const { status, snippet } = await readHttpErrorSnippet(response);
    console.warn(`[AutoPing] ${providerId}:${connection.id}: ping failed model=${model} status=${status} ${snippet}`);
    try { await response.body?.cancel?.(); } catch { /* noop */ }
    return {
      ok: false,
      status,
      errorCode: snippet,
      errorMessage: snippet,
      authFailure: isAutoPingAuthFailure(status),
    };
  }

  // Codex only starts the 5h window after the streaming response completes.
  const drained = await drainCodexPingStream(response);
  if (!drained.ok) {
    const snippet = drained.snippet || "sse_error";
    console.warn(
      `[AutoPing] ${providerId}:${connection.id}: ping failed model=${model} status=200 ${snippet}`,
    );
    return {
      ok: false,
      status: 200,
      errorCode: snippet,
      errorMessage: snippet,
      authFailure: false,
    };
  }
  return { ok: true, status: 200 };
}

async function runPingAttempt(handler, connection, providerConfig, proxyOptions, deps, provider, model) {
  const configWithModel = { ...providerConfig, pingModel: model };
  return handler.sendPing(connection, configWithModel, proxyOptions, deps, provider);
}

async function runPingWithDefaultFallback({
  handler,
  connection,
  providerConfig,
  proxyOptions,
  deps,
  provider,
  requestedModel,
  defaultModel,
}) {
  const primary = await runPingAttempt(handler, connection, providerConfig, proxyOptions, deps, provider, requestedModel);
  if (primary.ok) {
    return {
      outcome: primary,
      modelUsed: requestedModel,
      requestedModel,
      fallbackUsed: false,
    };
  }

  if (primary.authFailure || requestedModel === defaultModel) {
    return {
      outcome: primary,
      modelUsed: requestedModel,
      requestedModel,
      fallbackUsed: false,
    };
  }

  console.warn(
    `[AutoPing] ${provider}:${connection.id}: retrying ping with default model ${defaultModel} after ${requestedModel} failed`,
  );
  const fallback = await runPingAttempt(handler, connection, providerConfig, proxyOptions, deps, provider, defaultModel);
  if (fallback.ok) {
    console.log(`[AutoPing] ${provider}:${connection.id}: default fallback model ${defaultModel} succeeded`);
    return {
      outcome: fallback,
      modelUsed: defaultModel,
      requestedModel,
      fallbackUsed: true,
      primaryFailure: primary,
    };
  }

  console.warn(
    `[AutoPing] ${provider}:${connection.id}: default fallback model ${defaultModel} failed status=${fallback.status} ${fallback.errorCode || fallback.errorMessage}`,
  );
  return {
    outcome: fallback,
    modelUsed: defaultModel,
    requestedModel,
    fallbackUsed: false,
    primaryFailure: primary,
  };
}

function shouldSkipAfterFailure(state, key, nowMs = Date.now()) {
  const failedAt = state.failureCache[key];
  return failedAt && nowMs - failedAt < C.failureCooldownMs;
}

async function pingConnection(conn, provider, providerConfig, handler, deps, state = g, schedule = null, reactive = true, settings = null, disabledIds = []) {
  const key = cacheKey(provider, conn.id);

  // resetAt is stable for time-based windows; Codex polls every tick because inactive windows slide forward.
  // A schedule needs a fresh look every tick, since its slots do not depend on resetAt.
  const cachedReset = state.resetCache[key];
  if (!schedule && !providerConfig.pingWhenResetAtSlides && cachedReset && Date.now() < new Date(cachedReset).getTime() - C.refreshAheadMs) return;

  // Avoid hammering provider auth/quota endpoints if a ping failed recently.
  if (shouldSkipAfterFailure(state, key)) return;

  const proxyCfg = await deps.resolveConnectionProxyConfig(conn.providerSpecificData);
  const proxyOptions = buildProxyOptions(proxyCfg);

  let connection = conn;
  try {
    const r = await deps.refreshAndUpdateCredentials(connection, false, proxyOptions);
    connection = r.connection;
  } catch (e) {
    state.failureCache[key] = Date.now();
    console.warn(`[AutoPing] ${provider}:${conn.id}: refresh failed: ${e.message}`);
    return;
  }

  const usage = await handler.getUsage(connection.accessToken, proxyOptions);
  await unlockConnectionIfQuotaRecovered(connection, usage, deps.updateProviderConnection);
  const quotas = usage?.quotas || {};
  const quota = quotas?.[providerConfig.quotaKey];
  let resetAt = quota?.resetAt;
  if (resetAt) state.resetCache[key] = resetAt;

  if (providerConfig.skipWhenBlockingQuotaExhausted && hasExhaustedBlockingQuota(quotas, providerConfig.quotaKey)) return;
  if (isQuotaExhausted(quota)) return;

  const now = Date.now();
  let resetKey = resetAt ? normalizeResetKey(resetAt) : null;

  // Anchored schedule runs alongside the reactive path: it fires on its own wall-clock
  // slots, whether or not the provider reported a reset.
  const dueSlot = schedule ? getDuePingSlot(schedule, now) : null;
  const slotPending = Boolean(dueSlot) && connection.lastPingedSlotKey !== dueSlot.key;

  if (slotPending) {
    if (wasPingedRecently(connection, providerConfig.minPingIntervalMs, now)) return;
  } else {
    if (!reactive || !resetAt) return;

    const lastPingedResetKey = connection.lastPingedResetKey || normalizeResetKey(connection.lastPingedResetAt);

    // A tick may miss Claude's short lead window and observe the next reset.
    // Catch up the unpinged cached deadline, without marking that next cycle
    // as pinged. Keep the fresh reset in resetCache for subsequent ticks.
    if (!providerConfig.pingWhenResetAtSlides && cachedReset
      && lastPingedResetKey !== normalizeResetKey(cachedReset)
      && shouldPingForReset(providerConfig, cachedReset, cachedReset, now)) {
      resetAt = cachedReset;
      resetKey = normalizeResetKey(cachedReset);
    }

    // Claude waits for reset. Codex pings only when resetAt slides, which means the 5h window is inactive.
    if (!shouldPingForReset(providerConfig, cachedReset, resetAt, now)) return;
    if (wasPingedRecently(connection, providerConfig.minPingIntervalMs, now)) return;
    if (lastPingedResetKey === resetKey) return;
  }

  // Retain a caught-up deadline on HTTP failures or thrown transport errors so
  // the failure cooldown delays its retry rather than discarding the cycle.
  const catchingUpReset = resetAt !== quota?.resetAt;
  if (catchingUpReset) state.resetCache[key] = resetAt;
  const { effective: pingModel } = resolveEffectiveAutoPingModel(provider, settings || {}, {
    warn: console.warn,
    disabledIds,
  });
  if (!pingModel) {
    console.warn(`[AutoPing] ${provider}:${connection.id}: no eligible auto-ping model, skipping ping`);
    return;
  }
  const defaultModel = getDefaultAutoPingModel(provider);
  const run = await runPingWithDefaultFallback({
    handler,
    connection,
    providerConfig,
    proxyOptions,
    deps,
    provider,
    requestedModel: pingModel,
    defaultModel,
  });
  const pingedAt = new Date().toISOString();
  let errorCode;
  let errorMessage;
  if (run.outcome.ok && run.fallbackUsed && run.primaryFailure) {
    errorCode = run.primaryFailure.errorCode;
    errorMessage = run.primaryFailure.errorMessage;
  } else if (!run.outcome.ok) {
    const src = run.primaryFailure || run.outcome;
    errorCode = src?.errorCode;
    errorMessage = src?.errorMessage || run.outcome.errorMessage;
  }
  const autoPingLastResult = buildAutoPingLastResult({
    at: pingedAt,
    ok: run.outcome.ok,
    model: run.modelUsed,
    requestedModel: run.requestedModel,
    fallbackUsed: run.fallbackUsed,
    status: run.outcome.ok && run.fallbackUsed ? run.primaryFailure?.status : run.outcome.status,
    errorCode,
    errorMessage,
  });

  if (!run.outcome.ok) {
    state.failureCache[key] = Date.now();
    await deps.updateProviderConnection(connection.id, {
      autoPingLastResult,
      updatedAt: pingedAt,
    });
    console.warn(`[AutoPing] ${provider}:${connection.id}: ping failed (${slotPending ? `slot ${dueSlot.key}` : `reset ${resetAt}`})`);
    return;
  }

  if (catchingUpReset) state.resetCache[key] = quota.resetAt;
  delete state.failureCache[key];
  await deps.updateProviderConnection(connection.id, {
    ...(resetAt ? { lastPingedResetAt: resetAt, lastPingedResetKey: resetKey } : {}),
    ...(slotPending ? { lastPingedSlotKey: dueSlot.key } : {}),
    lastPingAt: pingedAt,
    autoPingLastResult,
    updatedAt: pingedAt,
  });
  console.log(`[AutoPing] ${provider}:${connection.id}: ping sent (${slotPending ? `slot ${dueSlot.key}` : `reset ${resetAt}`})${run.fallbackUsed ? " via default fallback" : ""}`);
}

function createDefaultDeps() {
  return {
    getSettings,
    getProviderConnections,
    updateProviderConnection,
    resolveConnectionProxyConfig,
    refreshAndUpdateCredentials,
    proxyAwareFetch,
    getExecutor,
  };
}

export async function runQuotaAutoPingTick(deps = createDefaultDeps(), state = g) {
  if (state.running) return;
  state.running = true;
  try {
    const settings = await deps.getSettings();
    let disabledByAlias = {};
    try {
      disabledByAlias = await getDisabledModels();
    } catch {
      disabledByAlias = {};
    }

    for (const [provider, providerConfig] of Object.entries(C.providers)) {
      const handler = providerHandlers[provider];
      if (!handler) continue;

      const enabledMap = settings?.[providerConfig.settingsKey]?.connections || {};
      const scheduleMap = settings?.[providerConfig.settingsKey]?.schedules || {};
      if (Object.keys(enabledMap).length === 0 && Object.keys(scheduleMap).length === 0) continue;

      const conns = await deps.getProviderConnections({ provider, isActive: true });
      // A schedule stands on its own: an account can run only on its slots, with the
      // reactive ping left off.
      const targets = conns.filter((conn) => (
        conn.authType === "oauth"
        && (enabledMap[conn.id] === true || normalizePingSchedule(scheduleMap[conn.id]) !== null)
      ));
      for (const conn of targets) {
        try {
          const schedule = getConnectionSchedule(settings, providerConfig, conn.id);
          const reactive = enabledMap[conn.id] === true;
          const disabledIds = disabledByAlias[providerAliasForAutoPing(provider)] || [];
          await pingConnection(conn, provider, providerConfig, handler, deps, state, schedule, reactive, settings, disabledIds);
        } catch (e) {
          state.failureCache[cacheKey(provider, conn.id)] = Date.now();
          console.warn(`[AutoPing] ${provider}:${conn.id}: ${e.message}`);
        }
      }
    }
  } catch (e) {
    console.warn("[AutoPing] tick error:", e.message);
  } finally {
    state.running = false;
  }
}

export function startQuotaAutoPing() {
  if (g.interval) return;
  console.log("[AutoPing] scheduler started");
  runQuotaAutoPingTick().catch(() => {});
  g.interval = setInterval(() => { runQuotaAutoPingTick().catch(() => {}); }, C.tickIntervalMs);
  if (g.interval.unref) g.interval.unref();
}

export function stopQuotaAutoPing() {
  if (!g.interval) return;
  clearInterval(g.interval);
  g.interval = null;
  console.log("[AutoPing] scheduler stopped");
}

// An opted-in account or a single enabled schedule is enough to need the scheduler.
export function hasAnyAutoPingEnabled(settings) {
  return Object.values(C.providers).some((providerConfig) => {
    const config = settings?.[providerConfig.settingsKey];
    return Object.values(config?.connections || {}).some(Boolean)
      || Object.values(config?.schedules || {}).some((schedule) => normalizePingSchedule(schedule) !== null);
  });
}

export function configureQuotaAutoPing(settings) {
  if (hasAnyAutoPingEnabled(settings)) startQuotaAutoPing();
  else stopQuotaAutoPing();
}

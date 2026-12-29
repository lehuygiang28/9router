import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

// SQLite adapter transactions use SAVEPOINTs without reentrancy; serialize settings
// read-merge-write so concurrent patches cannot nest and lose updates.
let settingsWriteQueue = Promise.resolve();

function enqueueSettingsWrite(task) {
  const run = settingsWriteQueue.then(task, task);
  settingsWriteQueue = run.catch(() => {});
  return run;
}

const DEFAULT_MITM_ROUTER_BASE = "http://localhost:20128";
const DEFAULT_HEADROOM_URL = process.env.HEADROOM_URL || "http://localhost:8787";

const DEFAULT_SETTINGS = {
  cloudEnabled: false,
  tunnelEnabled: false,
  tunnelUrl: "",
  tunnelProvider: "cloudflare",
  tailscaleEnabled: false,
  tailscaleUrl: "",
  stickyRoundRobinLimit: 3,
  providerStrategies: {},
  quotaVisibility: {},
  comboStrategy: "fallback",
  comboStickyRoundRobinLimit: 1,
  comboStrategies: {},
  capacityAdapter: {
    vision: { enabled: true, roundRobin: false, models: [] },
    pdf: { enabled: false, roundRobin: false, models: [] },
    audioInput: { enabled: true, roundRobin: false, models: [] },
    videoInput: { enabled: false, roundRobin: false, models: [] },
  },
  requireLogin: true,
  requireApiKey: true,
  tunnelDashboardAccess: true,
  authMode: "password",
  ssoType: "oidc",
  oidcIssuerUrl: "",
  oidcClientId: "",
  oidcClientSecret: "",
  oidcScopes: "openid profile email",
  oidcLoginLabel: "Sign in with OIDC",
  samlEntryPoint: "",
  samlIssuer: "urn:9router:sp",
  samlCert: "",
  samlLoginLabel: "Sign in with SAML SSO",
  samlAttributeEmail: "email",
  samlAttributeName: "name",
  enableObservability: false,
  observabilityMaxRecords: 1000,
  observabilityBatchSize: 20,
  observabilityFlushIntervalMs: 5000,
  observabilityMaxJsonSize: 128,
  usageHistoryRetentionDays: 90,
  outboundProxyEnabled: false,
  outboundProxyUrl: "",
  outboundNoProxy: "",
  mitmRouterBaseUrl: DEFAULT_MITM_ROUTER_BASE,
  dnsToolEnabled: {},
  rtkEnabled: true,
  headroomEnabled: false,
  headroomUrl: DEFAULT_HEADROOM_URL,
  headroomCompressUserMessages: false,
  headroomTimeoutMs: 3000,
  cavemanEnabled: false,
  cavemanLevel: "full",
  ponytailEnabled: false,
  ponytailLevel: "full",
  // User-authored system prompt, injected independently of the built-in savers.
  customPromptEnabled: false,
  customPrompt: "",
  // REA allow: replace built-in security-policy paragraphs with REA guidance.
  reaAllowEnabled: false,
  pxpipeEnabled: false,
  pxpipeAutoInstall: true,
  pxpipeMinChars: 25000,
  pxpipeTimeoutMs: 15000,
  // Per-provider user header overrides applied at dispatch: { [providerId]: { headers: {..} } }
  providerOverrides: {},
};

async function readRaw() {
  const db = await getAdapter();
  const row = await db.get(`SELECT data FROM settings WHERE id = 1`);
  return row ? parseJson(row.data, {}) : {};
}

// Merge raw settings with defaults; backward-compat for missing keys
export function mergeWithDefaults(raw) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw || {}) };
  for (const [key, defVal] of Object.entries(DEFAULT_SETTINGS)) {
    if (merged[key] === undefined) {
      if (
        key === "outboundProxyEnabled" &&
        typeof merged.outboundProxyUrl === "string" &&
        merged.outboundProxyUrl.trim()
      ) {
        merged[key] = true;
      } else {
        merged[key] = defVal;
      }
    }
  }
  if (merged.capacityAdapter && typeof merged.capacityAdapter === "object") {
    for (const capKey of Object.keys(merged.capacityAdapter)) {
      const entry = merged.capacityAdapter[capKey];
      if (Array.isArray(entry?.models)) {
        entry.models = entry.models.map((m) =>
          m === "oc/mimo-v2.5-free" ? "oc/mimo-v2.6-flash-free" : m
        );
      }
    }
  }
  return merged;
}

export async function getSettings() {
  const raw = await readRaw();
  return mergeWithDefaults(raw);
}

// Atomic read-merge-write inside transaction (prevents losing concurrent updates)
/** Atomically upsert or delete one provider's header override (avoids lost concurrent writes). */
/** Atomically set or clear one auto-ping model (null/empty removes the provider key). */
export async function patchAutoPingModel(providerId, modelId) {
  return enqueueSettingsWrite(async () => {
    const db = await getAdapter();
    let next;
    await db.transaction(async () => {
      const row = await db.get(`SELECT data FROM settings WHERE id = 1`);
      const current = row ? parseJson(row.data, {}) : {};
      const autoPingModels = { ...(current.autoPingModels || {}) };
      const trimmed = typeof modelId === "string" ? modelId.trim() : "";
      if (!trimmed) delete autoPingModels[providerId];
      else autoPingModels[providerId] = trimmed;
      next = Object.keys(autoPingModels).length
        ? { ...current, autoPingModels }
        : (() => {
          const { autoPingModels: _removed, ...rest } = current;
          return rest;
        })();
      await db.run(
        `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
        [stringifyJson(next)],
      );
    });
    return mergeWithDefaults(next);
  });
}

export async function patchProviderOverride(providerId, override) {
  return enqueueSettingsWrite(async () => {
  const db = await getAdapter();
  let next;
  await db.transaction(async () => {
    const row = await db.get(`SELECT data FROM settings WHERE id = 1`);
    const current = row ? parseJson(row.data, {}) : {};
    const providerOverrides = { ...(current.providerOverrides || {}) };
    if (override) providerOverrides[providerId] = override;
    else delete providerOverrides[providerId];
    next = { ...current, providerOverrides };
    await db.run(
      `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [stringifyJson(next)],
    );
  });
  return mergeWithDefaults(next);
  });
}

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SCOPED_MESSAGE_ROLES = new Set(["system", "developer", "user", "assistant"]);

function emptyScopedPrompts() {
  return { providers: {}, models: {}, combos: {} };
}

/** Normalize one stored scope value (legacy string or message array) for API output. */
export function normalizeScopedMessageList(value) {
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

/** Validate PATCH payload; supports legacy `prompt` string or `messages` array. */
export function parsePatchScopedMessages({ messages, prompt } = {}) {
  if (messages !== undefined) {
    if (!Array.isArray(messages)) {
      const err = new Error("messages must be an array");
      err.status = 400;
      throw err;
    }
    const out = [];
    for (const item of messages) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        const err = new Error("Each message must be an object");
        err.status = 400;
        throw err;
      }
      if (item.content !== undefined && typeof item.content !== "string") {
        const err = new Error("message content must be a string");
        err.status = 400;
        throw err;
      }
      const content = typeof item.content === "string" ? item.content.trim() : "";
      if (!content) continue;
      const roleRaw = item.role === undefined || item.role === null ? "system" : String(item.role).trim().toLowerCase();
      if (!SCOPED_MESSAGE_ROLES.has(roleRaw)) {
        const err = new Error("Invalid message role");
        err.status = 400;
        throw err;
      }
      out.push({ role: roleRaw, content });
    }
    return out;
  }
  if (prompt !== undefined && prompt !== null && typeof prompt !== "string") {
    const err = new Error("prompt must be a string");
    err.status = 400;
    throw err;
  }
  return normalizeScopedMessageList(prompt ?? "");
}

export function normalizeScopedPrompts(raw) {
  const sp = raw?.scopedPrompts;
  if (!sp || typeof sp !== "object" || Array.isArray(sp)) return emptyScopedPrompts();
  const providers = {};
  if (sp.providers && typeof sp.providers === "object" && !Array.isArray(sp.providers)) {
    for (const [pid, val] of Object.entries(sp.providers)) {
      if (UNSAFE_OBJECT_KEYS.has(pid)) continue;
      const msgs = normalizeScopedMessageList(val);
      if (msgs.length) providers[pid] = msgs;
    }
  }
  const combos = {};
  if (sp.combos && typeof sp.combos === "object" && !Array.isArray(sp.combos)) {
    for (const [cid, val] of Object.entries(sp.combos)) {
      if (UNSAFE_OBJECT_KEYS.has(cid)) continue;
      const msgs = normalizeScopedMessageList(val);
      if (msgs.length) combos[cid] = msgs;
    }
  }
  const models = {};
  if (sp.models && typeof sp.models === "object" && !Array.isArray(sp.models)) {
    for (const [pid, nested] of Object.entries(sp.models)) {
      if (UNSAFE_OBJECT_KEYS.has(pid) || !nested || typeof nested !== "object" || Array.isArray(nested)) continue;
      const modelEntries = {};
      for (const [mid, val] of Object.entries(nested)) {
        if (UNSAFE_OBJECT_KEYS.has(mid)) continue;
        const msgs = normalizeScopedMessageList(val);
        if (msgs.length) modelEntries[mid] = msgs;
      }
      if (Object.keys(modelEntries).length) models[pid] = modelEntries;
    }
  }
  return { providers, models, combos };
}

function isSafeKey(id) {
  return typeof id === "string" && id.length > 0 && !UNSAFE_OBJECT_KEYS.has(id);
}

export async function patchScopedPrompt(patch) {
  const { scope, providerId, modelId, comboId, messages, prompt } = patch || {};
  if (scope !== "provider" && scope !== "model" && scope !== "combo") {
    const err = new Error("Invalid scope");
    err.status = 400;
    throw err;
  }
  const normalized = parsePatchScopedMessages({ messages, prompt });

  return enqueueSettingsWrite(async () => {
  const db = await getAdapter();
  let next;
  await db.transaction(async () => {
    const row = await db.get(`SELECT data FROM settings WHERE id = 1`);
    const current = row ? parseJson(row.data, {}) : {};
    const scoped = normalizeScopedPrompts(current);

    if (scope === "provider") {
      if (!isSafeKey(providerId)) {
        const err = new Error("Invalid providerId");
        err.status = 400;
        throw err;
      }
      if (normalized.length) scoped.providers[providerId] = normalized;
      else delete scoped.providers[providerId];
    } else if (scope === "combo") {
      if (!isSafeKey(comboId)) {
        const err = new Error("Invalid comboId");
        err.status = 400;
        throw err;
      }
      if (normalized.length) scoped.combos[comboId] = normalized;
      else delete scoped.combos[comboId];
    } else {
      if (!isSafeKey(providerId) || !isSafeKey(modelId)) {
        const err = new Error("Invalid providerId or modelId");
        err.status = 400;
        throw err;
      }
      if (normalized.length) {
        scoped.models[providerId] = { ...(scoped.models[providerId] || {}), [modelId]: normalized };
      } else {
        const nested = { ...(scoped.models[providerId] || {}) };
        delete nested[modelId];
        if (Object.keys(nested).length) scoped.models[providerId] = nested;
        else delete scoped.models[providerId];
      }
    }

    const hasAny = Object.keys(scoped.providers).length
      || Object.keys(scoped.combos).length
      || Object.keys(scoped.models).length;
    next = hasAny
      ? { ...current, scopedPrompts: scoped }
      : (() => {
        const { scopedPrompts: _removed, ...rest } = current;
        return rest;
      })();
    await db.run(
      `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [stringifyJson(next)],
    );
  });
  return mergeWithDefaults(next);
  });
}

export async function updateSettings(updates) {
  return enqueueSettingsWrite(async () => {
  const db = await getAdapter();
  let next;
  await db.transaction(async () => {
    const row = await db.get(`SELECT data FROM settings WHERE id = 1`);
    const current = row ? parseJson(row.data, {}) : {};
    next = { ...current, ...updates };
    await db.run(
      `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [stringifyJson(next)],
    );
  });
  if (
    Object.prototype.hasOwnProperty.call(updates, "enableObservability")
    || Object.prototype.hasOwnProperty.call(updates, "observabilityMaxJsonSize")
  ) {
    try {
      const { resetObservabilityConfigCache } = await import("./requestDetailsRepo.js");
      resetObservabilityConfigCache();
    } catch {}
  }
  return mergeWithDefaults(next);
  });
}

export async function isCloudEnabled() {
  const settings = await getSettings();
  return settings.cloudEnabled === true;
}

export async function getCloudUrl() {
  const settings = await getSettings();
  return (
    settings.cloudUrl ||
    process.env.CLOUD_URL ||
    process.env.NEXT_PUBLIC_CLOUD_URL ||
    ""
  );
}

export async function exportSettings() {
  return await readRaw();
}

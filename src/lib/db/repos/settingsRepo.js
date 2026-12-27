import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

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
export async function patchProviderOverride(providerId, override) {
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
}

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function emptyScopedPrompts() {
  return { providers: {}, models: {}, combos: {} };
}

export function normalizeScopedPrompts(raw) {
  const sp = raw?.scopedPrompts;
  if (!sp || typeof sp !== "object" || Array.isArray(sp)) return emptyScopedPrompts();
  const providers = sp.providers && typeof sp.providers === "object" && !Array.isArray(sp.providers)
    ? { ...sp.providers }
    : {};
  const combos = sp.combos && typeof sp.combos === "object" && !Array.isArray(sp.combos)
    ? { ...sp.combos }
    : {};
  const models = {};
  if (sp.models && typeof sp.models === "object" && !Array.isArray(sp.models)) {
    for (const [pid, nested] of Object.entries(sp.models)) {
      if (UNSAFE_OBJECT_KEYS.has(pid) || !nested || typeof nested !== "object" || Array.isArray(nested)) continue;
      models[pid] = { ...nested };
    }
  }
  return { providers, models, combos };
}

function trimOrNull(text) {
  if (typeof text !== "string") return null;
  const t = text.trim();
  return t || null;
}

function isSafeKey(id) {
  return typeof id === "string" && id.length > 0 && !UNSAFE_OBJECT_KEYS.has(id);
}

export async function patchScopedPrompt(patch) {
  const { scope, providerId, modelId, comboId, prompt } = patch || {};
  if (scope !== "provider" && scope !== "model" && scope !== "combo") {
    const err = new Error("Invalid scope");
    err.status = 400;
    throw err;
  }
  const trimmed = trimOrNull(prompt);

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
      if (trimmed) scoped.providers[providerId] = trimmed;
      else delete scoped.providers[providerId];
    } else if (scope === "combo") {
      if (!isSafeKey(comboId)) {
        const err = new Error("Invalid comboId");
        err.status = 400;
        throw err;
      }
      if (trimmed) scoped.combos[comboId] = trimmed;
      else delete scoped.combos[comboId];
    } else {
      if (!isSafeKey(providerId) || !isSafeKey(modelId)) {
        const err = new Error("Invalid providerId or modelId");
        err.status = 400;
        throw err;
      }
      if (trimmed) {
        scoped.models[providerId] = { ...(scoped.models[providerId] || {}), [modelId]: trimmed };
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
}

export async function updateSettings(updates) {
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

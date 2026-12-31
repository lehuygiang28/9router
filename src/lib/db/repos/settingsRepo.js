import { randomUUID } from "node:crypto";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { getMeta, getMetaSync, setMetaSync } from "../helpers/metaStore.js";
import { isInternalOnlyHost } from "@/shared/utils/ssrfGuard.js";

let settingsWriteQueue = Promise.resolve();

function enqueueSettingsWrite(task) {
  const run = settingsWriteQueue.then(task, task);
  settingsWriteQueue = run.catch(() => {});
  return run;
}

export const OIDC_MODES = ["oidc", "sso", "both"];
const PASSWORD_SESSION_VERSION = "dashboardPasswordVersion";
const LEGACY_OIDC_ISSUER = "legacyOidcIssuer";
const PENDING_DNS = "pending:";

const DEFAULT_MITM_ROUTER_BASE = "http://localhost:20128";
const LOCAL_HEADROOM_URL = "http://localhost:8787";
const APPROVED_HEADROOM_URL = "approvedHeadroomUrl";
const LOCAL_HEADROOM_DEFAULTS = new Set([LOCAL_HEADROOM_URL, "http://127.0.0.1:8787", "http://[::1]:8787"]);

export function normalizeHeadroomUrl(value) {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (!/^https?:\/\/[^/]/i.test(raw) || /[\s\\?#@]/.test(raw) || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  if (url.port === "0" || /%(?:2f|5c|00|0a|0d)/i.test(url.pathname)) return null;
  return url.href.replace(/\/+$/, "");
}

export const DEFAULT_HEADROOM_URL = normalizeHeadroomUrl(process.env.HEADROOM_URL || LOCAL_HEADROOM_URL);

export function configuredHeadroomUrl(value) {
  return value == null || value === "" ? DEFAULT_HEADROOM_URL : normalizeHeadroomUrl(value);
}

export async function approvedHeadroomUrl(value) {
  const url = configuredHeadroomUrl(value);
  if (!url || url === DEFAULT_HEADROOM_URL || LOCAL_HEADROOM_DEFAULTS.has(url)) return url;
  try {
    return await getMeta(APPROVED_HEADROOM_URL) === url ? url : null;
  } catch {
    console.error("Failed to read Headroom approval");
    return null;
  }
}

export async function approveCurrentHeadroomUrl(value) {
  const url = normalizeHeadroomUrl(value);
  if (!url) return false;
  const db = await getAdapter();
  const approved = await db.transaction(async () => {
    const raw = await readRawFromAdapter(db);
    if (configuredHeadroomUrl(raw.headroomUrl) !== url) return false;
    await setMetaSync(db, APPROVED_HEADROOM_URL, url);
    return true;
  });
  if (approved) db.flushSync?.();
  return approved;
}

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
  customPromptEnabled: false,
  customPrompt: "",
  customPromptConfig: null,
  // REA allow: replace built-in security-policy paragraphs with REA guidance.
  reaAllowEnabled: false,
  pxpipeEnabled: false,
  pxpipeAutoInstall: true,
  pxpipeMinChars: 25000,
  pxpipeTimeoutMs: 15000,
  // Per-provider user header overrides applied at dispatch: { [providerId]: { headers: {..} } }
  providerOverrides: {},
};

export function withoutPasswordInputs(settings) {
  if (!settings || (!Object.hasOwn(settings, "currentPassword") && !Object.hasOwn(settings, "newPassword"))) {
    return settings;
  }
  const { currentPassword, newPassword, ...rest } = settings;
  return rest;
}


export class PasswordChangedError extends Error {}

export function assertPasswordUnchanged(settings, expectedHash) {
  if ((settings.password ?? null) !== expectedHash) {
    throw new PasswordChangedError("Password changed. Please sign in again.");
  }
}

export async function getPasswordSessionVersion(expectedHash) {
  const version = await getMeta(PASSWORD_SESSION_VERSION);
  if (expectedHash !== undefined) assertPasswordUnchanged(await readRawFromAdapter(await getAdapter()), expectedHash);
  return version;
}

export async function rotatePasswordSessions(db) {
  await setMetaSync(db, PASSWORD_SESSION_VERSION, randomUUID());
}

export async function rotateRestoredPasswordSessions(db, settings) {
  const current = await readRawFromAdapter(db);
  if ((current.password ?? null) === (settings?.password ?? null)) return false;
  await rotatePasswordSessions(db);
  return true;
}

export function isOidcConfigured(settings) {
  return [settings?.oidcIssuerUrl, settings?.oidcClientId, settings?.oidcClientSecret]
    .every(value => typeof value === "string" && value.trim());
}

function httpsIssuer(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!/^https:\/\/[^/]/i.test(raw) || /[\s\\?#]/.test(raw) || !URL.canParse(raw)) return "";
  const url = new URL(raw);
  return url.username || url.password ? "" : url.href.replace(/\/+$/, "");
}

// Record a single upgrade decision, including an empty decision for new installs.
export async function preserveLegacyOidcIssuer(db) {
  if ((await getMetaSync(db, LEGACY_OIDC_ISSUER)) !== null) return;
  const row = await db.get(`SELECT data FROM settings WHERE id = 1`);
  const settings = parseJson(row?.data, {});
  const active = OIDC_MODES.includes(settings?.authMode) && (settings.ssoType || "oidc") === "oidc";
  const issuer = active && isOidcConfigured(settings) ? httpsIssuer(settings.oidcIssuerUrl) : "";
  const internal = issuer && await isInternalOnlyHost(new URL(issuer).hostname);
  const value = internal === null ? PENDING_DNS + issuer : internal ? issuer : "";
  await db.run(`INSERT INTO _meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO NOTHING`,
    [LEGACY_OIDC_ISSUER, value]);
}

export async function isLegacyOidcIssuer(issuer) {
  const candidate = httpsIssuer(issuer.href);
  if (!candidate) return false;
  const db = await getAdapter();
  const stored = await getMetaSync(db, LEGACY_OIDC_ISSUER);
  if (stored !== PENDING_DNS + candidate) return stored === candidate;

  const internal = await isInternalOnlyHost(issuer.hostname);
  if (internal === null) return false;
  // A concurrent issuer change must win over a late DNS response.
  await db.run(`UPDATE _meta SET value = ? WHERE key = ? AND value = ?`,
    [internal ? candidate : "", LEGACY_OIDC_ISSUER, stored]);
  return (await getMetaSync(db, LEGACY_OIDC_ISSUER)) === candidate;
}

// A replacement or restore may retire the exception, never grant a new one.
export async function retainLegacyOidcIssuer(db, issuerUrl) {
  const issuer = httpsIssuer(issuerUrl);
  await db.run(`UPDATE _meta SET value = '' WHERE key = ? AND value NOT IN ('', ?, ?)`,
    [LEGACY_OIDC_ISSUER, issuer, PENDING_DNS + issuer]);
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
  // Switching providers can leave the legacy OIDC-only mode alongside an explicit SAML selection.
  if (merged.authMode === "oidc" && merged.ssoType === "saml") merged.authMode = "sso";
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
  const config = merged.customPromptConfig;
  if (!Array.isArray(config?.presets)) {
    merged.customPromptConfig = legacyPromptConfig(merged.customPrompt);
  } else {
    merged.customPrompt = config.presets.find(p => p?.name === config.active)?.system ?? "";
  }
  return merged;
}

function legacyPromptConfig(system) {
  if (typeof system !== "string" || !system) return { active: "", presets: [] };
  const name = "Default";
  return { active: name, presets: [{ name, system, pairs: [] }] };
}

async function readRawFromAdapter(db) {
  const row = await db.get(`SELECT data FROM settings WHERE id = 1`);
  return row ? withoutPasswordInputs(parseJson(row.data, {})) : {};
}

export async function getSettings() {
  return mergeWithDefaults(await readRawFromAdapter(await getAdapter()));
}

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

// Atomic read-merge-write inside transaction (prevents losing concurrent updates)
export async function updateSettings(updates, validateUpdate) {
  return enqueueSettingsWrite(async () => {
    const db = await getAdapter();
    let next;
    const passwordUpdate = Object.hasOwn(updates, "password");
    await db.transaction(async () => {
      const current = await readRawFromAdapter(db);
      next = { ...current, ...updates };
      validateUpdate?.(current, next);
      if (passwordUpdate) await rotatePasswordSessions(db);
      if (current.oidcIssuerUrl !== next.oidcIssuerUrl) await retainLegacyOidcIssuer(db, next.oidcIssuerUrl);
      // Legacy clients edit only the active preset's system text, never its pairs.
      if (typeof updates.customPrompt === "string" && !updates.customPromptConfig) {
        const config = current.customPromptConfig;
        const active = config?.presets?.find(p => p.name === config.active);
        if (active) active.system = updates.customPrompt;
        else next.customPromptConfig = legacyPromptConfig(updates.customPrompt);
      }
      if (next.customPromptConfig) delete next.customPrompt;
      next = withoutPasswordInputs(next);
      await db.run(
        `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
        [stringifyJson(next)],
      );
    });
    if (passwordUpdate) db.flushSync?.();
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
  return readRawFromAdapter(await getAdapter());
}

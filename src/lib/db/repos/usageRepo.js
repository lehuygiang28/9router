import { EventEmitter } from "events";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { invalidateUsageReadCache, withUsageReadCache } from "../usageStatsCache.js";
import { aggregateUsageStatsSince, fillChartBucketsFromHistory } from "../usageHistoryAggregate.js";
import { getMeta, setMeta } from "../helpers/metaStore.js";
import {
  UTC_TIME_ZONE,
  formatChartDateInZone,
  formatChartTimeInZone,
  formatServerLogDate,
  getDateKeyInZone,
  getUtcDateKey,
  normalizeTimestampForApi,
  parseTimestamp,
  resolveViewerTimeZone,
  buildViewerDayStarts,
  buildViewerDayStartsBetween,
  isNewerTimestamp,
  startOfDayInViewerZoneMs,
  toUtcIso,
  viewerPeriodStartMs,
} from "@/lib/time.js";

const DIRECT_COMBO_KEY = "__direct__";
const DIRECT_COMBO_LABEL = "Direct / No Combo";

function normalizeCombo(combo) {
  return typeof combo === "string" && combo.trim() ? combo : null;
}

function maskApiKey(key) {
  if (!key || typeof key !== "string") return null;
  const trimmed = key.trim();
  if (trimmed.length <= 12) return trimmed.charAt(0) + "***";
  // Keep the tail: keys sharing a machine-id prefix (team keys) must not collide.
  return trimmed.slice(0, 8) + "***" + trimmed.slice(-4);
}

function serviceTierFromEntry(entry) {
  if (entry?.serviceTier === "priority" || entry?.serviceTier === "ultrafast") return entry.serviceTier;
  return undefined;
}

function serviceTierFromMeta(meta) {
  const parsed = typeof meta === "string" ? parseJson(meta, {}) : (meta || {});
  const tier = parsed?.serviceTier;
  if (tier === "priority" || tier === "ultrafast") return tier;
  return undefined;
}

function serviceTierLogSuffix(metaOrTier) {
  const tier = metaOrTier === "priority" || metaOrTier === "ultrafast"
    ? metaOrTier
    : serviceTierFromMeta(metaOrTier);
  if (!tier) return "";
  const label = tier === "priority" ? "fast" : "ultrafast";
  return ` | tier=${label}`;
}

function mapRecentRequestFields(e, { includeCached = false } = {}) {
  const t = e.tokens || {};
  const serviceTier = serviceTierFromEntry(e) || serviceTierFromMeta(e.meta);
  const row = {
    timestamp: normalizeTimestampForApi(e.timestamp),
    model: e.model,
    provider: e.provider || "",
    promptTokens: t.prompt_tokens || t.input_tokens || 0,
    completionTokens: t.completion_tokens || t.output_tokens || 0,
    status: e.status || "ok",
  };
  if (includeCached) {
    row.cachedTokens = t.cached_tokens || t.cache_read_input_tokens || 0;
  }
  if (serviceTier) row.serviceTier = serviceTier;
  return row;
}

function usageHistoryServiceTierFields(meta) {
  const serviceTier = serviceTierFromMeta(meta);
  return serviceTier ? { serviceTier } : {};
}

function patchRingServiceTier(entry, tier) {
  if (!tier) return;
  const tokens = entry.tokens || {};
  const promptTokens = tokens.prompt_tokens || tokens.input_tokens || 0;
  const completionTokens = tokens.completion_tokens || tokens.output_tokens || 0;
  for (const ringEntry of recentRing.items) {
    const rt = ringEntry.tokens || {};
    const ringPrompt = rt.prompt_tokens || rt.input_tokens || 0;
    const ringCompletion = rt.completion_tokens || rt.output_tokens || 0;
    if (
      normalizeTimestampForApi(ringEntry.timestamp) === normalizeTimestampForApi(entry.timestamp)
      && (ringEntry.provider || "") === (entry.provider || "")
      && (ringEntry.model || "") === (entry.model || "")
      && (ringEntry.connectionId || "") === (entry.connectionId || "")
      && (ringEntry.apiKey || "") === (entry.apiKey || "")
      && ringPrompt === promptTokens
      && ringCompletion === completionTokens
    ) {
      ringEntry.serviceTier = tier;
      ringEntry.meta = { ...parseJson(ringEntry.meta, {}), serviceTier: tier };
      break;
    }
  }
}

const IMAGE_GENERATION_ENDPOINT = /^\/(?:api\/)?v1\/images\/generations\/?$/;
const PENDING_TIMEOUT_MS = 60 * 1000;
const RING_CAP = 50;
const RECENT_REQUEST_LIMIT = 20;
const CONN_CACHE_TTL_MS = 30 * 1000;
const PERIOD_MS = { "24h": 86400000, "7d": 604800000, "30d": 2592000000, "60d": 5184000000 };
const PERIOD_DAYS = { "7d": 7, "30d": 30, "60d": 60 };
const LAST_USED_OVERLAY_MS = 2 * 86400000;

// In-memory state shared across Next.js modules
if (!global._pendingRequests) global._pendingRequests = { byModel: {}, byAccount: {} };
if (!global._lastErrorProvider) global._lastErrorProvider = { provider: "", ts: 0 };
if (!global._statsEmitter) {
  global._statsEmitter = new EventEmitter();
  global._statsEmitter.setMaxListeners(50);
}
if (!global._pendingTimers) global._pendingTimers = {};
if (!global._recentRing) global._recentRing = { items: [], initialized: false };
if (!global._connectionMapCache) global._connectionMapCache = { map: {}, ts: 0 };
if (!global._statsEmitTimers) global._statsEmitTimers = { pending: null, update: null };

const pendingRequests = global._pendingRequests;
const lastErrorProvider = global._lastErrorProvider;
const pendingTimers = global._pendingTimers;
const recentRing = global._recentRing;
const connCache = global._connectionMapCache;
const statsEmitTimers = global._statsEmitTimers;

export const statsEmitter = global._statsEmitter;

function scheduleStatsEvent(event, delayMs = 150) {
  const key = event === "update" ? "update" : "pending";
  if (statsEmitTimers[key]) return;
  statsEmitTimers[key] = setTimeout(() => {
    statsEmitTimers[key] = null;
    statsEmitter.emit(event);
  }, delayMs);
  statsEmitTimers[key]?.unref?.();
}

/**
 * UTC calendar day for usageDaily rows (stable regardless of container TZ).
 * Pre-existing rows keyed by server-local days may not align until they age out; totals stay correct via usageHistory.
 */
function getStorageDateKey(timestamp) {
  return getUtcDateKey(timestamp ? parseTimestamp(timestamp) ?? timestamp : new Date());
}

function addToCounter(target, key, values) {
  if (!target[key]) target[key] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
  target[key].requests += values.requests || 1;
  target[key].promptTokens += values.promptTokens || 0;
  target[key].completionTokens += values.completionTokens || 0;
  target[key].cachedTokens += values.cachedTokens || 0;
  target[key].cost += values.cost || 0;
  if (values.meta) Object.assign(target[key], values.meta);
}

function aggregateEntryToDay(day, entry) {
  const promptTokens = entry.tokens?.prompt_tokens || entry.tokens?.input_tokens || 0;
  const completionTokens = entry.tokens?.completion_tokens || entry.tokens?.output_tokens || 0;
  const cachedTokens = entry.tokens?.cached_tokens || entry.tokens?.cache_read_input_tokens || 0;
  const cost = entry.cost || 0;
  const vals = { promptTokens, completionTokens, cachedTokens, cost };

  day.requests = (day.requests || 0) + 1;
  day.promptTokens = (day.promptTokens || 0) + promptTokens;
  day.completionTokens = (day.completionTokens || 0) + completionTokens;
  day.cachedTokens = (day.cachedTokens || 0) + cachedTokens;
  day.cost = (day.cost || 0) + cost;

  day.byProvider ||= {};
  day.byModel ||= {};
  day.byAccount ||= {};
  day.byApiKey ||= {};
  day.byEndpoint ||= {};
  day.byCombo ||= {};

  if (entry.provider) addToCounter(day.byProvider, entry.provider, vals);

  const modelKey = entry.provider ? `${entry.model}|${entry.provider}` : entry.model;
  addToCounter(day.byModel, modelKey, { ...vals, meta: { rawModel: entry.model, provider: entry.provider } });

  if (entry.connectionId) {
    addToCounter(day.byAccount, entry.connectionId, { ...vals, meta: { rawModel: entry.model, provider: entry.provider } });
  }

  const apiKeyVal = entry.apiKey && typeof entry.apiKey === "string" ? entry.apiKey : "local-no-key";
  const akModelKey = `${apiKeyVal}|${entry.model}|${entry.provider || "unknown"}`;
  addToCounter(day.byApiKey, akModelKey, { ...vals, meta: { rawModel: entry.model, provider: entry.provider, apiKey: entry.apiKey || null } });

  const endpoint = entry.endpoint || "Unknown";
  const epKey = `${endpoint}|${entry.model}|${entry.provider || "unknown"}`;
  addToCounter(day.byEndpoint, epKey, { ...vals, meta: { endpoint, rawModel: entry.model, provider: entry.provider } });

  const comboVal = normalizeCombo(entry.combo);
  const comboKey = `${comboVal || DIRECT_COMBO_KEY}|${entry.model}|${entry.provider || "unknown"}`;
  addToCounter(day.byCombo, comboKey, { ...vals, meta: { combo: comboVal, rawModel: entry.model, provider: entry.provider } });
}

function pushToRing(entry) {
  recentRing.items.push(entry);
  if (recentRing.items.length > RING_CAP) {
    recentRing.items = recentRing.items.slice(-RING_CAP);
  }
}

async function getConnectionMapCached() {
  if (Date.now() - connCache.ts < CONN_CACHE_TTL_MS) return connCache.map;
  try {
    const { getProviderConnections } = await import("./connectionsRepo.js");
    const all = await getProviderConnections();
    const map = {};
    for (const c of all) map[c.id] = c.name || c.email || c.id;
    connCache.map = map;
    connCache.ts = Date.now();
  } catch {}
  return connCache.map;
}

async function ensureRingInitialized() {
  if (recentRing.initialized) return;
  recentRing.initialized = true;
  try {
    const db = await getAdapter();
    const rows = await db.all(`SELECT timestamp, provider, model, connectionId, apiKey, endpoint, cost, status, tokens, meta FROM usageHistory ORDER BY id DESC LIMIT ?`, [RING_CAP]);
    recentRing.items = rows.reverse().map((r) => {
      const meta = parseJson(r.meta, {});
      const serviceTier = serviceTierFromMeta(meta);
      return {
        timestamp: normalizeTimestampForApi(r.timestamp), provider: r.provider, model: r.model, connectionId: r.connectionId,
        apiKey: r.apiKey, endpoint: r.endpoint, cost: r.cost, status: r.status,
        tokens: parseJson(r.tokens, {}),
        meta,
        ...(serviceTier ? { serviceTier } : {}),
      };
    });
  } catch {}
}

async function calculateCost(provider, model, tokens) {
  if (!tokens || !provider || !model) return 0;
  try {
    const { getPricingForModel } = await import("./pricingRepo.js");
    const pricing = await getPricingForModel(provider, model);
    if (!pricing) return 0;

    // Delegate the actual math to the single source of truth (avoids the two
    // copies drifting apart — see open-sse/providers/pricing.js for the
    // cache-inclusive prompt_tokens convention this assumes).
    const { calculateCostFromTokens } = await import("open-sse/providers/pricing.js");
    return calculateCostFromTokens(tokens, pricing);
  } catch (e) {
    console.error("Error calculating cost:", e);
    return 0;
  }
}

export function trackPendingRequest(model, provider, connectionId, started, error = false) {
  const modelKey = provider ? `${model} (${provider})` : model;
  const timerKey = `${connectionId}|${modelKey}`;

  if (!pendingRequests.byModel[modelKey]) pendingRequests.byModel[modelKey] = 0;
  pendingRequests.byModel[modelKey] = Math.max(0, pendingRequests.byModel[modelKey] + (started ? 1 : -1));
  if (pendingRequests.byModel[modelKey] === 0) delete pendingRequests.byModel[modelKey];

  if (connectionId) {
    if (!pendingRequests.byAccount[connectionId]) pendingRequests.byAccount[connectionId] = {};
    if (!pendingRequests.byAccount[connectionId][modelKey]) pendingRequests.byAccount[connectionId][modelKey] = 0;
    pendingRequests.byAccount[connectionId][modelKey] = Math.max(0, pendingRequests.byAccount[connectionId][modelKey] + (started ? 1 : -1));
    if (pendingRequests.byAccount[connectionId][modelKey] === 0) {
      delete pendingRequests.byAccount[connectionId][modelKey];
      if (Object.keys(pendingRequests.byAccount[connectionId]).length === 0) {
        delete pendingRequests.byAccount[connectionId];
      }
    }
  }

  if (started) {
    clearTimeout(pendingTimers[timerKey]);
    pendingTimers[timerKey] = setTimeout(() => {
      delete pendingTimers[timerKey];
      if (pendingRequests.byModel[modelKey] > 0) pendingRequests.byModel[modelKey] = 0;
      if (connectionId && pendingRequests.byAccount[connectionId]?.[modelKey] > 0) {
        pendingRequests.byAccount[connectionId][modelKey] = 0;
      }
      scheduleStatsEvent("pending");
    }, PENDING_TIMEOUT_MS);
  } else {
    clearTimeout(pendingTimers[timerKey]);
    delete pendingTimers[timerKey];
  }

  if (!started && error && provider) {
    lastErrorProvider.provider = provider.toLowerCase();
    lastErrorProvider.ts = Date.now();
  }

  // [PENDING] console line removed; lifecycle is visible via "▶" and "📊 done" lines
  scheduleStatsEvent("pending");
}

export async function getActiveRequests() {
  const activeRequests = [];
  const connectionMap = await getConnectionMapCached();

  for (const [connectionId, models] of Object.entries(pendingRequests.byAccount)) {
    for (const [modelKey, count] of Object.entries(models)) {
      if (count > 0) {
        const accountName = connectionMap[connectionId] || `Account ${connectionId.slice(0, 8)}...`;
        const match = modelKey.match(/^(.*) \((.*)\)$/);
        activeRequests.push({
          model: match ? match[1] : modelKey,
          provider: match ? match[2] : "unknown",
          account: accountName, count,
        });
      }
    }
  }

  await ensureRingInitialized();
  const recentRequests = buildRecentRequests(
    [...recentRing.items].sort((a, b) => (parseTimestamp(b.timestamp) ?? 0) - (parseTimestamp(a.timestamp) ?? 0)),
  );

  const errorProvider = (Date.now() - lastErrorProvider.ts < 10000) ? lastErrorProvider.provider : "";
  return { activeRequests, recentRequests, errorProvider, pending: pendingRequests };
}

function buildRecentRequests(rows) {
  const seen = new Set();
  const recent = [];
  for (const row of rows) {
    const timestamp = row.timestamp;
    const model = row.model;
    const provider = row.provider || "";
    const tokens = parseJson(row.tokens, {}) || {};
    const promptTokens = tokens.prompt_tokens || tokens.input_tokens || row.promptTokens || 0;
    const completionTokens = tokens.completion_tokens || tokens.output_tokens || row.completionTokens || 0;

    if (!IMAGE_GENERATION_ENDPOINT.test(row.endpoint || "")) {
      if (promptTokens === 0 && completionTokens === 0) continue;
      const minute = timestamp ? timestamp.slice(0, 16) : "";
      const key = `${model}|${provider}|${promptTokens}|${completionTokens}|${minute}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }

    const meta = parseJson(row.meta, {});
    const serviceTier = serviceTierFromMeta(meta);
    const item = {
      timestamp,
      model,
      provider,
      promptTokens,
      completionTokens,
      cachedTokens: tokens.cached_tokens || tokens.cache_read_input_tokens || 0,
      status: row.status || "ok",
    };
    if (serviceTier) item.serviceTier = serviceTier;
    recent.push(item);
    if (recent.length >= RECENT_REQUEST_LIMIT) break;
  }
  return recent;
}

export async function saveRequestUsage(entry) {
  try {
    const db = await getAdapter();

    if (!entry.timestamp) entry.timestamp = toUtcIso();
    else entry.timestamp = toUtcIso(entry.timestamp);
    entry.cost = await calculateCost(entry.provider, entry.model, entry.tokens);

    const tokens = entry.tokens || {};
    const promptTokens = tokens.prompt_tokens || tokens.input_tokens || 0;
    const completionTokens = tokens.completion_tokens || tokens.output_tokens || 0;

    let inserted = false;
    let usageReadCacheDirty = false;

    // All 3 writes (history insert, daily upsert, lifetime counter) in ONE transaction.
    // better-sqlite3 is sync → no JS yield mid-transaction → no race in same process.
    await db.transaction(async () => {
      const existing = !IMAGE_GENERATION_ENDPOINT.test(entry.endpoint || "") && await db.get(
        `SELECT id, endpoint, combo, meta FROM usageHistory
         WHERE timestamp = ?
           AND COALESCE(provider, '') = COALESCE(?, '')
           AND COALESCE(model, '') = COALESCE(?, '')
           AND COALESCE(connectionId, '') = COALESCE(?, '')
           AND COALESCE(apiKey, '') = COALESCE(?, '')
           AND promptTokens = ?
           AND completionTokens = ?
         ORDER BY id DESC LIMIT 1`,
        [
          entry.timestamp, entry.provider || null, entry.model || null,
          entry.connectionId || null, entry.apiKey || null,
          promptTokens, completionTokens,
        ]
      );

      const comboVal = normalizeCombo(entry.combo);
      if (existing) {
        const patchComboOrEndpoint = (!existing.endpoint && entry.endpoint) || (!existing.combo && comboVal);
        const incomingTier = serviceTierFromEntry(entry);
        const needsTierMeta = incomingTier && !serviceTierFromMeta(existing.meta);
        if (patchComboOrEndpoint) {
          await db.run(
            `UPDATE usageHistory SET endpoint = COALESCE(endpoint, ?), combo = COALESCE(combo, ?) WHERE id = ?`,
            [entry.endpoint || null, comboVal, existing.id],
          );
          usageReadCacheDirty = true;
        }
        if (needsTierMeta) {
          const mergedMeta = { ...parseJson(existing.meta, {}), serviceTier: incomingTier };
          await db.run(
            `UPDATE usageHistory SET meta = ? WHERE id = ?`,
            [stringifyJson(mergedMeta), existing.id],
          );
          usageReadCacheDirty = true;
          patchRingServiceTier(entry, incomingTier);
        }
        return;
      }

      const persistedTier = serviceTierFromEntry(entry);
      const metaPayload = persistedTier ? { serviceTier: persistedTier } : {};

      await db.run(
        `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, combo, promptTokens, completionTokens, cost, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          entry.timestamp, entry.provider || null, entry.model || null,
          entry.connectionId || null, entry.apiKey || null, entry.endpoint || null, comboVal,
          promptTokens, completionTokens, entry.cost || 0, entry.status || "ok",
          stringifyJson(tokens), stringifyJson(metaPayload),
        ]
      );

      const dateKey = getStorageDateKey(entry.timestamp);
      const row = await db.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [dateKey]);
      const day = row ? parseJson(row.data, {}) : {
        requests: 0, promptTokens: 0, completionTokens: 0, cost: 0,
        byProvider: {}, byModel: {}, byAccount: {}, byApiKey: {}, byEndpoint: {}, byCombo: {},
      };
      aggregateEntryToDay(day, entry);
      await db.run(`INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`, [dateKey, stringifyJson(day)]);

      // Atomic counter increment in same transaction
      const cur = await db.get(`SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'`);
      const next = (cur ? parseInt(cur.value, 10) : 0) + 1;
      await db.run(`INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [String(next)]);
      inserted = true;
    });

    if (inserted) {
      if (serviceTierFromEntry(entry)) {
        entry.meta = { serviceTier: entry.serviceTier };
      }
      pushToRing(entry);
      invalidateUsageReadCache();
      scheduleStatsEvent("update", 250);
    } else if (usageReadCacheDirty) {
      invalidateUsageReadCache();
    }
  } catch (e) {
    console.error("Failed to save usage stats:", e);
  }
}

export async function getUsageHistory(filter = {}) {
  const db = await getAdapter();
  const conds = [];
  const params = [];

  if (filter.provider) { conds.push("provider = ?"); params.push(filter.provider); }
  if (filter.model) { conds.push("model = ?"); params.push(filter.model); }
  if (filter.startDate) { conds.push("timestamp >= ?"); params.push(new Date(filter.startDate).toISOString()); }
  if (filter.endDate) { conds.push("timestamp <= ?"); params.push(new Date(filter.endDate).toISOString()); }

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  let limit = Number.parseInt(filter.limit, 10);
  if (!Number.isFinite(limit) || limit <= 0) limit = 1000;
  if (limit > 5000) limit = 5000;
  params.push(limit);
  const rows = await db.all(
    `SELECT timestamp, provider, model, connectionId, apiKey, endpoint, cost, status, tokens, meta FROM usageHistory ${where} ORDER BY id DESC LIMIT ?`,
    params,
  );

  return rows.map((r) => ({
    timestamp: normalizeTimestampForApi(r.timestamp), provider: r.provider, model: r.model,
    connectionId: r.connectionId, apiKeyMasked: maskApiKey(r.apiKey), endpoint: r.endpoint,
    cost: r.cost, status: r.status, tokens: parseJson(r.tokens, {}),
    ...usageHistoryServiceTierFields(r.meta),
  }));
}

async function loadDaysInRange(adapter, maxDays) {
  if (maxDays == null) {
    return await adapter.all(`SELECT dateKey, data FROM usageDaily ORDER BY dateKey ASC`);
  }
  const todayStart = startOfDayInViewerZoneMs(Date.now(), UTC_TIME_ZONE);
  const cutoffStart = todayStart - (maxDays - 1) * 86400000;
  const cutoffKey = getUtcDateKey(cutoffStart);
  return await adapter.all(
    `SELECT dateKey, data FROM usageDaily WHERE dateKey >= ? ORDER BY dateKey ASC`,
    [cutoffKey],
  );
}

async function overlayLastUsedFromHistory(db, stats, connectionMap, overlayCutoffIso) {
  const params = [overlayCutoffIso];

  const modelRows = await db.all(
    `SELECT provider, model, MAX(timestamp) AS timestamp FROM usageHistory WHERE timestamp >= ? GROUP BY provider, model`,
    params,
  );
  for (const e of modelRows) {
    const modelKey = e.provider ? `${e.model} (${e.provider})` : e.model;
    if (stats.byModel[modelKey] && isNewerTimestamp(e.timestamp, stats.byModel[modelKey].lastUsed)) {
      stats.byModel[modelKey].lastUsed = e.timestamp;
    }
  }

  const accountRows = await db.all(
    `SELECT connectionId, provider, model, MAX(timestamp) AS timestamp
     FROM usageHistory WHERE timestamp >= ? AND connectionId IS NOT NULL
     GROUP BY connectionId, provider, model`,
    params,
  );
  for (const e of accountRows) {
    const accountName = connectionMap[e.connectionId] || `Account ${e.connectionId.slice(0, 8)}...`;
    const accountKey = `${e.model} (${e.provider} - ${accountName})`;
    if (stats.byAccount[accountKey] && isNewerTimestamp(e.timestamp, stats.byAccount[accountKey].lastUsed)) {
      stats.byAccount[accountKey].lastUsed = e.timestamp;
    }
  }

  const apiKeyRows = await db.all(
    `SELECT apiKey, provider, model, MAX(timestamp) AS timestamp
     FROM usageHistory WHERE timestamp >= ? AND apiKey IS NOT NULL AND apiKey <> ''
     GROUP BY apiKey, provider, model`,
    params,
  );
  for (const e of apiKeyRows) {
    const apiKeyKey = `${e.apiKey}|${e.model}|${e.provider || "unknown"}`;
    if (stats.byApiKey[apiKeyKey] && isNewerTimestamp(e.timestamp, stats.byApiKey[apiKeyKey].lastUsed)) {
      stats.byApiKey[apiKeyKey].lastUsed = e.timestamp;
    }
  }

  const localApiRows = await db.all(
    `SELECT provider, model, MAX(timestamp) AS timestamp
     FROM usageHistory WHERE timestamp >= ? AND (apiKey IS NULL OR apiKey = '')
     GROUP BY provider, model`,
    params,
  );
  for (const e of localApiRows) {
    const apiKeyKey = `local-no-key|${e.model}|${e.provider || "unknown"}`;
    if (stats.byApiKey[apiKeyKey] && isNewerTimestamp(e.timestamp, stats.byApiKey[apiKeyKey].lastUsed)) {
      stats.byApiKey[apiKeyKey].lastUsed = e.timestamp;
    }
  }

  const endpointRows = await db.all(
    `SELECT endpoint, provider, model, MAX(timestamp) AS timestamp
     FROM usageHistory WHERE timestamp >= ? GROUP BY endpoint, provider, model`,
    params,
  );
  for (const e of endpointRows) {
    const endpoint = e.endpoint || "Unknown";
    const endpointKey = `${endpoint}|${e.model}|${e.provider || "unknown"}`;
    if (stats.byEndpoint[endpointKey] && isNewerTimestamp(e.timestamp, stats.byEndpoint[endpointKey].lastUsed)) {
      stats.byEndpoint[endpointKey].lastUsed = e.timestamp;
    }
  }

  const comboRows = await db.all(
    `SELECT CASE WHEN combo IS NULL OR combo = '' THEN '__direct__' ELSE combo END AS combo_bucket, provider, model, MAX(timestamp) AS timestamp
     FROM usageHistory WHERE timestamp >= ?
     GROUP BY CASE WHEN combo IS NULL OR combo = '' THEN '__direct__' ELSE combo END, provider, model`,
    params,
  );
  for (const e of comboRows) {
    const comboKey = `${e.combo_bucket || DIRECT_COMBO_KEY}|${e.model}|${e.provider || "unknown"}`;
    if (stats.byCombo[comboKey] && isNewerTimestamp(e.timestamp, stats.byCombo[comboKey].lastUsed)) {
      stats.byCombo[comboKey].lastUsed = e.timestamp;
    }
  }
}

async function computeUsageStats(period = "all", viewerTimeZone = UTC_TIME_ZONE, customRange = null) {
  const tz = resolveViewerTimeZone(viewerTimeZone);
  const db = await getAdapter();

  const [{ getProviderConnections }, { getApiKeys }, { getProviderNodes }] = await Promise.all([
    import("./connectionsRepo.js"),
    import("./apiKeysRepo.js"),
    import("./nodesRepo.js"),
  ]);

  let allConnections = [];
  try { allConnections = await getProviderConnections(); } catch {}
  const connectionMap = {};
  for (const c of allConnections) connectionMap[c.id] = c.name || c.email || c.id;

  const providerNodeNameMap = {};
  try {
    const nodes = await getProviderNodes();
    for (const n of nodes) if (n.id && n.name) providerNodeNameMap[n.id] = n.name;
  } catch {}

  let allApiKeys = [];
  try { allApiKeys = await getApiKeys(); } catch {}
  const apiKeyMap = {};
  for (const k of allApiKeys) {
    if (k.key) apiKeyMap[k.key.trim()] = { name: k.name, id: k.id, createdAt: k.createdAt };
  }

  const recentRows = await db.all(
    `SELECT timestamp, provider, model, endpoint, tokens, status, meta FROM usageHistory ORDER BY id DESC LIMIT 100`,
  );
  const recentRequests = buildRecentRequests(recentRows);

  const stats = {
    totalRequests: 0,
    totalPromptTokens: 0, totalCompletionTokens: 0, totalCachedTokens: 0, totalCost: 0,
    byProvider: {}, byModel: {}, byAccount: {}, byApiKey: {}, byEndpoint: {}, byCombo: {},
    last10Minutes: [],
    pending: pendingRequests,
    activeRequests: [],
    recentRequests,
    errorProvider: (Date.now() - lastErrorProvider.ts < 10000) ? lastErrorProvider.provider : "",
  };

  // Active requests
  for (const [connectionId, models] of Object.entries(pendingRequests.byAccount)) {
    for (const [modelKey, count] of Object.entries(models)) {
      if (count > 0) {
        const accountName = connectionMap[connectionId] || `Account ${connectionId.slice(0, 8)}...`;
        const match = modelKey.match(/^(.*) \((.*)\)$/);
        stats.activeRequests.push({
          model: match ? match[1] : modelKey,
          provider: match ? match[2] : "unknown",
          account: accountName, count,
        });
      }
    }
  }

  // last10Minutes — query 10min window
  const now = new Date();
  const currentMinuteStart = new Date(Math.floor(now.getTime() / 60000) * 60000);
  const tenMinutesAgo = new Date(currentMinuteStart.getTime() - 9 * 60 * 1000);
  const bucketMap = {};
  for (let i = 0; i < 10; i++) {
    const ts = currentMinuteStart.getTime() - (9 - i) * 60 * 1000;
    bucketMap[ts] = { requests: 0, promptTokens: 0, completionTokens: 0, cost: 0 };
    stats.last10Minutes.push(bucketMap[ts]);
  }
  const recent10 = await db.all(
    `SELECT timestamp, promptTokens, completionTokens, cost FROM usageHistory WHERE timestamp >= ? AND timestamp <= ?`,
    [tenMinutesAgo.toISOString(), now.toISOString()]
  );
  for (const r of recent10) {
    const tt = (parseTimestamp(r.timestamp) ?? new Date(0)).getTime();
    const minuteStart = Math.floor(tt / 60000) * 60000;
    if (bucketMap[minuteStart]) {
      bucketMap[minuteStart].requests++;
      bucketMap[minuteStart].promptTokens += r.promptTokens || 0;
      bucketMap[minuteStart].completionTokens += r.completionTokens || 0;
      bucketMap[minuteStart].cost += r.cost || 0;
    }
  }

  // usageDaily is UTC-day keyed — fast for UTC viewers. Non-UTC multi-day uses SQL aggregates + viewer cutoff.
  const useDailySummary =
    period !== "24h" &&
    period !== "today" &&
    (period === "all" || (PERIOD_DAYS[period] && tz === UTC_TIME_ZONE));

  if (useDailySummary) {
    const maxDays = PERIOD_DAYS[period] || null;
    const dayRows = await loadDaysInRange(db, maxDays);

    for (const dr of dayRows) {
      const dateKey = dr.dateKey;
      const day = parseJson(dr.data, {});
      stats.totalPromptTokens += day.promptTokens || 0;
      stats.totalCompletionTokens += day.completionTokens || 0;
      stats.totalCachedTokens += day.cachedTokens || 0;
      stats.totalCost += day.cost || 0;

      for (const [prov, p] of Object.entries(day.byProvider || {})) {
        if (!stats.byProvider[prov]) stats.byProvider[prov] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
        stats.byProvider[prov].requests += p.requests || 0;
        stats.byProvider[prov].promptTokens += p.promptTokens || 0;
        stats.byProvider[prov].completionTokens += p.completionTokens || 0;
        stats.byProvider[prov].cachedTokens += p.cachedTokens || 0;
        stats.byProvider[prov].cost += p.cost || 0;
      }

      for (const [mk, m] of Object.entries(day.byModel || {})) {
        const rawModel = m.rawModel || mk.split("|")[0];
        const provider = m.provider || mk.split("|")[1] || "";
        const statsKey = provider ? `${rawModel} (${provider})` : rawModel;
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        if (!stats.byModel[statsKey]) {
          stats.byModel[statsKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, lastUsed: dateKey };
        }
        stats.byModel[statsKey].requests += m.requests || 0;
        stats.byModel[statsKey].promptTokens += m.promptTokens || 0;
        stats.byModel[statsKey].completionTokens += m.completionTokens || 0;
        stats.byModel[statsKey].cachedTokens += m.cachedTokens || 0;
        stats.byModel[statsKey].cost += m.cost || 0;
        if (dateKey > (stats.byModel[statsKey].lastUsed || "")) stats.byModel[statsKey].lastUsed = dateKey;
      }

      for (const [connId, a] of Object.entries(day.byAccount || {})) {
        const accountName = connectionMap[connId] || `Account ${connId.slice(0, 8)}...`;
        const rawModel = a.rawModel || "";
        const provider = a.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        const accountKey = `${rawModel} (${provider} - ${accountName})`;
        if (!stats.byAccount[accountKey]) {
          stats.byAccount[accountKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, connectionId: connId, accountName, lastUsed: dateKey };
        }
        stats.byAccount[accountKey].requests += a.requests || 0;
        stats.byAccount[accountKey].promptTokens += a.promptTokens || 0;
        stats.byAccount[accountKey].completionTokens += a.completionTokens || 0;
        stats.byAccount[accountKey].cachedTokens += a.cachedTokens || 0;
        stats.byAccount[accountKey].cost += a.cost || 0;
        if (dateKey > (stats.byAccount[accountKey].lastUsed || "")) stats.byAccount[accountKey].lastUsed = dateKey;
      }

      for (const [akKey, ak] of Object.entries(day.byApiKey || {})) {
        const rawModel = ak.rawModel || "";
        const provider = ak.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        const apiKeyVal = ak.apiKey ? ak.apiKey.trim() : null;
        const keyInfo = apiKeyVal ? apiKeyMap[apiKeyVal] : null;
        const apiKeyMasked = maskApiKey(apiKeyVal);
        const keyName = keyInfo?.name || (apiKeyVal ? (apiKeyMasked || apiKeyVal.slice(0, 8) + "...") : "Local (No API Key)");
        const apiKeyKey = apiKeyMasked || "local-no-key";
        if (!stats.byApiKey[akKey]) {
          stats.byApiKey[akKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, apiKeyMasked, keyName, apiKeyKey, lastUsed: dateKey };
        }
        stats.byApiKey[akKey].requests += ak.requests || 0;
        stats.byApiKey[akKey].promptTokens += ak.promptTokens || 0;
        stats.byApiKey[akKey].completionTokens += ak.completionTokens || 0;
        stats.byApiKey[akKey].cachedTokens += ak.cachedTokens || 0;
        stats.byApiKey[akKey].cost += ak.cost || 0;
        if (dateKey > (stats.byApiKey[akKey].lastUsed || "")) stats.byApiKey[akKey].lastUsed = dateKey;
      }

      for (const [epKey, ep] of Object.entries(day.byEndpoint || {})) {
        const endpoint = ep.endpoint || epKey.split("|")[0] || "Unknown";
        const rawModel = ep.rawModel || "";
        const provider = ep.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        if (!stats.byEndpoint[epKey]) {
          stats.byEndpoint[epKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, endpoint, rawModel, provider: providerDisplayName, lastUsed: dateKey };
        }
        stats.byEndpoint[epKey].requests += ep.requests || 0;
        stats.byEndpoint[epKey].promptTokens += ep.promptTokens || 0;
        stats.byEndpoint[epKey].completionTokens += ep.completionTokens || 0;
        stats.byEndpoint[epKey].cachedTokens += ep.cachedTokens || 0;
        stats.byEndpoint[epKey].cost += ep.cost || 0;
        if (dateKey > (stats.byEndpoint[epKey].lastUsed || "")) stats.byEndpoint[epKey].lastUsed = dateKey;
      }

      const dayByComboEntries = Object.entries(day.byCombo || {});
      if (dayByComboEntries.length > 0) {
        for (const [rawComboKey, cb] of dayByComboEntries) {
          const comboVal = normalizeCombo(cb.combo);
          const rawModel = cb.rawModel || "";
          const provider = cb.provider || "";
          const providerDisplayName = providerNodeNameMap[provider] || provider;
          const comboKey = comboVal
            ? rawComboKey
            : `${DIRECT_COMBO_KEY}|${rawModel}|${provider || "unknown"}`;
          if (!stats.byCombo[comboKey]) {
            stats.byCombo[comboKey] = {
              requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0,
              combo: comboVal, comboName: comboVal || DIRECT_COMBO_LABEL,
              rawModel, provider: providerDisplayName, lastUsed: dateKey,
            };
          }
          stats.byCombo[comboKey].requests += cb.requests || 0;
          stats.byCombo[comboKey].promptTokens += cb.promptTokens || 0;
          stats.byCombo[comboKey].completionTokens += cb.completionTokens || 0;
          stats.byCombo[comboKey].cachedTokens += cb.cachedTokens || 0;
          stats.byCombo[comboKey].cost += cb.cost || 0;
          if (dateKey > (stats.byCombo[comboKey].lastUsed || "")) stats.byCombo[comboKey].lastUsed = dateKey;
        }
      } else {
        // Legacy pre-migration usageDaily rows have no byCombo rollup: attribute under Direct / No Combo.
        for (const [mk, m] of Object.entries(day.byModel || {})) {
          const rawModel = m.rawModel || mk.split("|")[0];
          const provider = m.provider || mk.split("|")[1] || "";
          const providerDisplayName = providerNodeNameMap[provider] || provider;
          const comboKey = `${DIRECT_COMBO_KEY}|${rawModel}|${provider || "unknown"}`;
          if (!stats.byCombo[comboKey]) {
            stats.byCombo[comboKey] = {
              requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0,
              combo: null, comboName: DIRECT_COMBO_LABEL,
              rawModel, provider: providerDisplayName, lastUsed: dateKey,
            };
          }
          stats.byCombo[comboKey].requests += m.requests || 0;
          stats.byCombo[comboKey].promptTokens += m.promptTokens || 0;
          stats.byCombo[comboKey].completionTokens += m.completionTokens || 0;
          stats.byCombo[comboKey].cachedTokens += m.cachedTokens || 0;
          stats.byCombo[comboKey].cost += m.cost || 0;
          if (dateKey > (stats.byCombo[comboKey].lastUsed || "")) stats.byCombo[comboKey].lastUsed = dateKey;
        }
      }
    }

    // Refine lastUsed from raw history for the last 2 days only (perf). Older activity keeps
    // day-level lastUsed from usageDaily; totals are unchanged.
    const overlayCutoffIso = new Date(Date.now() - LAST_USED_OVERLAY_MS).toISOString();
    await overlayLastUsedFromHistory(db, stats, connectionMap, overlayCutoffIso);
  } else {
    // Live history (today / 24h / custom / viewer-local multi-day when tz !== UTC)
    let cutoff;
    const todayStart = startOfDayInViewerZoneMs(Date.now(), tz);
    if (period === "custom" && customRange) {
      const startIso = toUtcIso(customRange.startMs);
      const endExclusiveIso = toUtcIso(customRange.endExclusiveMs);
      await aggregateUsageStatsSince(
        db,
        startIso,
        { stats, connectionMap, providerNodeNameMap, apiKeyMap },
        endExclusiveIso,
      );
    } else if (period === "today") {
      cutoff = toUtcIso(todayStart);
    } else if (period === "24h") {
      cutoff = new Date(Date.now() - PERIOD_MS["24h"]).toISOString();
    } else if (PERIOD_DAYS[period]) {
      cutoff = toUtcIso(viewerPeriodStartMs(PERIOD_DAYS[period], Date.now(), tz));
      await aggregateUsageStatsSince(db, cutoff, {
        stats,
        connectionMap,
        providerNodeNameMap,
        apiKeyMap,
      });
    } else if (period !== "custom") {
      throw new Error(`Unexpected stats period in live-history branch: ${period}`);
    }
    if (!PERIOD_DAYS[period] && period !== "custom") {
    const filtered = await db.all(
      `SELECT timestamp, provider, model, connectionId, apiKey, endpoint, combo, promptTokens, completionTokens, cost, tokens FROM usageHistory WHERE timestamp >= ?`,
      [cutoff]
    );

    for (const r of filtered) {
      const tokens = parseJson(r.tokens, {}) || {};
      const promptTokens = tokens.prompt_tokens || tokens.input_tokens || r.promptTokens || 0;
      const completionTokens = tokens.completion_tokens || tokens.output_tokens || r.completionTokens || 0;
      const cachedTokens = tokens.cached_tokens || tokens.cache_read_input_tokens || 0;
      const entryCost = r.cost || 0;
      const providerDisplayName = providerNodeNameMap[r.provider] || r.provider;

      stats.totalPromptTokens += promptTokens;
      stats.totalCompletionTokens += completionTokens;
      stats.totalCachedTokens += cachedTokens;
      stats.totalCost += entryCost;

      if (!stats.byProvider[r.provider]) stats.byProvider[r.provider] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
      stats.byProvider[r.provider].requests++;
      stats.byProvider[r.provider].promptTokens += promptTokens;
      stats.byProvider[r.provider].completionTokens += completionTokens;
      stats.byProvider[r.provider].cachedTokens += cachedTokens;
      stats.byProvider[r.provider].cost += entryCost;

      const modelKey = r.provider ? `${r.model} (${r.provider})` : r.model;
      if (!stats.byModel[modelKey]) {
        stats.byModel[modelKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, lastUsed: r.timestamp };
      }
      stats.byModel[modelKey].requests++;
      stats.byModel[modelKey].promptTokens += promptTokens;
      stats.byModel[modelKey].completionTokens += completionTokens;
      stats.byModel[modelKey].cachedTokens += cachedTokens;
      stats.byModel[modelKey].cost += entryCost;
      if (isNewerTimestamp(r.timestamp, stats.byModel[modelKey].lastUsed)) stats.byModel[modelKey].lastUsed = normalizeTimestampForApi(r.timestamp);

      if (r.connectionId) {
        const accountName = connectionMap[r.connectionId] || `Account ${r.connectionId.slice(0, 8)}...`;
        const accountKey = `${r.model} (${r.provider} - ${accountName})`;
        if (!stats.byAccount[accountKey]) {
          stats.byAccount[accountKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, connectionId: r.connectionId, accountName, lastUsed: r.timestamp };
        }
        stats.byAccount[accountKey].requests++;
        stats.byAccount[accountKey].promptTokens += promptTokens;
        stats.byAccount[accountKey].completionTokens += completionTokens;
        stats.byAccount[accountKey].cachedTokens += cachedTokens;
        stats.byAccount[accountKey].cost += entryCost;
        if (isNewerTimestamp(r.timestamp, stats.byAccount[accountKey].lastUsed)) stats.byAccount[accountKey].lastUsed = normalizeTimestampForApi(r.timestamp);
      }

      if (r.apiKey && typeof r.apiKey === "string") {
        const apiKeyVal = r.apiKey.trim();
        const keyInfo = apiKeyMap[apiKeyVal];
        const apiKeyMasked = maskApiKey(apiKeyVal);
        const keyName = keyInfo?.name || apiKeyMasked || r.apiKey.slice(0, 8) + "...";
        // Key by the FULL api key (same as the daily rollup + lastUsed overlay)
        // — masking here collided all keys sharing a prefix into one bucket.
        const akKey = `${r.apiKey}|${r.model}|${r.provider || "unknown"}`;
        if (!stats.byApiKey[akKey]) {
          stats.byApiKey[akKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, apiKeyMasked, keyName, apiKeyKey: apiKeyMasked, lastUsed: r.timestamp };
        }
        const ake = stats.byApiKey[akKey];
        ake.requests++; ake.promptTokens += promptTokens; ake.completionTokens += completionTokens; ake.cachedTokens += cachedTokens; ake.cost += entryCost;
        if (isNewerTimestamp(r.timestamp, ake.lastUsed)) ake.lastUsed = normalizeTimestampForApi(r.timestamp);
      } else {
        if (!stats.byApiKey["local-no-key"]) {
          stats.byApiKey["local-no-key"] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, apiKeyMasked: null, keyName: "Local (No API Key)", apiKeyKey: "local-no-key", lastUsed: r.timestamp };
        }
        const ake = stats.byApiKey["local-no-key"];
        ake.requests++; ake.promptTokens += promptTokens; ake.completionTokens += completionTokens; ake.cachedTokens += cachedTokens; ake.cost += entryCost;
        if (isNewerTimestamp(r.timestamp, ake.lastUsed)) ake.lastUsed = normalizeTimestampForApi(r.timestamp);
      }

      const endpoint = r.endpoint || "Unknown";
      const epKey = `${endpoint}|${r.model}|${r.provider || "unknown"}`;
      if (!stats.byEndpoint[epKey]) {
        stats.byEndpoint[epKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, endpoint, rawModel: r.model, provider: providerDisplayName, lastUsed: r.timestamp };
      }
      const epe = stats.byEndpoint[epKey];
      epe.requests++; epe.promptTokens += promptTokens; epe.completionTokens += completionTokens; epe.cachedTokens += cachedTokens; epe.cost += entryCost;
      if (isNewerTimestamp(r.timestamp, epe.lastUsed)) epe.lastUsed = normalizeTimestampForApi(r.timestamp);

      const comboVal = normalizeCombo(r.combo);
      const comboKey = `${comboVal || DIRECT_COMBO_KEY}|${r.model}|${r.provider || "unknown"}`;
      if (!stats.byCombo[comboKey]) {
        stats.byCombo[comboKey] = {
          requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0,
          combo: comboVal, comboName: comboVal || DIRECT_COMBO_LABEL,
          rawModel: r.model, provider: providerDisplayName, lastUsed: r.timestamp,
        };
      }
      const cbe = stats.byCombo[comboKey];
      cbe.requests++; cbe.promptTokens += promptTokens; cbe.completionTokens += completionTokens; cbe.cachedTokens += cachedTokens; cbe.cost += entryCost;
      if (isNewerTimestamp(r.timestamp, cbe.lastUsed)) cbe.lastUsed = normalizeTimestampForApi(r.timestamp);
    }
    }
  }

  stats.totalRequests = Object.values(stats.byProvider).reduce((sum, p) => sum + (p.requests || 0), 0);
  return stats;
}

export async function getUsageStats(period = "all", viewerTimeZone = UTC_TIME_ZONE, customRange = null) {
  const tz = resolveViewerTimeZone(viewerTimeZone);
  const cacheKey = customRange
    ? `custom|${customRange.startDate}|${customRange.endDate}`
    : period;
  return withUsageReadCache("stats", cacheKey, tz, () => computeUsageStats(period, tz, customRange));
}

async function computeChartData(period = "7d", viewerTimeZone = UTC_TIME_ZONE, customRange = null) {
  const db = await getAdapter();
  const tz = resolveViewerTimeZone(viewerTimeZone);
  const now = Date.now();

  if (period === "today") {
    const bucketMs = 3600000;
    const startTime = startOfDayInViewerZoneMs(now, tz);
    const endTime = startOfDayInViewerZoneMs(startTime + 36 * 3600000, tz);
    const dayLengthMs = Math.max(bucketMs, endTime - startTime);
    const bucketCount = Math.ceil(dayLengthMs / bucketMs);
    const labelFn = (ts) => formatChartTimeInZone(ts, tz);
    const buckets = Array.from({ length: bucketCount }, (_, i) => ({
      label: labelFn(startTime + i * bucketMs),
      tokens: 0,
      cost: 0,
      requests: 0,
    }));

    const rows = await db.all(
      `SELECT timestamp, promptTokens, completionTokens, cost FROM usageHistory WHERE timestamp >= ?`,
      [toUtcIso(startTime)]
    );
    for (const r of rows) {
      const t = (parseTimestamp(r.timestamp) ?? new Date(r.timestamp)).getTime();
      if (t < startTime || t >= endTime) continue;
      const idx = Math.floor((t - startTime) / bucketMs);
      if (idx >= 0 && idx < bucketCount) {
        buckets[idx].tokens += (r.promptTokens || 0) + (r.completionTokens || 0);
        buckets[idx].cost += r.cost || 0;
        buckets[idx].requests += 1;
      }
    }
    return buckets;
  }

  if (period === "custom" && customRange) {
    const dayStarts = buildViewerDayStartsBetween(customRange.startMs, customRange.endMs, tz);
    const buckets = dayStarts.map((dayStartMs) => ({
      dateKey: getDateKeyInZone(dayStartMs, tz),
      label: formatChartDateInZone(dayStartMs, tz),
      tokens: 0,
      cost: 0,
      requests: 0,
    }));
    const startIso = toUtcIso(customRange.startMs);
    const endExclusiveIso = toUtcIso(customRange.endExclusiveMs);
    await fillChartBucketsFromHistory(db, startIso, tz, buckets, endExclusiveIso);
    return buckets.map(({ label, tokens, cost, requests }) => ({ label, tokens, cost, requests }));
  }

  if (period === "24h") {
    const bucketCount = 24;
    const bucketMs = 3600000;
    const labelFn = (ts) => formatChartTimeInZone(ts, tz);
    const startTime = now - bucketCount * bucketMs;
    const buckets = Array.from({ length: bucketCount }, (_, i) => ({ label: labelFn(startTime + i * bucketMs), tokens: 0, cost: 0, requests: 0 }));

    const rows = await db.all(
      `SELECT timestamp, promptTokens, completionTokens, cost FROM usageHistory WHERE timestamp >= ?`,
      [new Date(startTime).toISOString()]
    );
    for (const r of rows) {
      const t = (parseTimestamp(r.timestamp) ?? new Date(r.timestamp)).getTime();
      if (t < startTime || t > now) continue;
      const idx = Math.min(Math.floor((t - startTime) / bucketMs), bucketCount - 1);
      buckets[idx].tokens += (r.promptTokens || 0) + (r.completionTokens || 0);
      buckets[idx].cost += r.cost || 0;
      buckets[idx].requests += 1;
    }
    return buckets;
  }

  const labelFn = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });

  if (period === "all") {
    const dayRows = await loadDaysInRange(db, null);
    if (!dayRows.length) return [];
    const dayMap = {};
    for (const r of dayRows) dayMap[r.dateKey] = parseJson(r.data, {});

    const earliest = new Date(dayRows[0].dateKey + "T00:00:00");
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const diffDays = Math.max(1, Math.round((today - earliest) / 86400000) + 1);

    return Array.from({ length: diffDays }, (_, i) => {
      const d = new Date(earliest);
      d.setDate(d.getDate() + i);
      const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const dayData = dayMap[dateKey];
      return {
        label: labelFn(d),
        tokens: dayData ? (dayData.promptTokens || 0) + (dayData.completionTokens || 0) : 0,
        cost: dayData ? (dayData.cost || 0) : 0,
        requests: dayData ? (dayData.requests || 0) : 0,
      };
    });
  }

  const bucketCount = period === "7d" ? 7 : period === "30d" ? 30 : 60;
  const dayStarts = buildViewerDayStarts(bucketCount, now, tz);

  const buckets = dayStarts.map((dayStartMs) => ({
    dateKey: getDateKeyInZone(dayStartMs, tz),
    label: formatChartDateInZone(dayStartMs, tz),
    tokens: 0,
    cost: 0,
    requests: 0,
  }));
  if (tz === UTC_TIME_ZONE) {
    const dayRows = await loadDaysInRange(db, bucketCount);
    const dayMap = {};
    for (const r of dayRows) dayMap[r.dateKey] = parseJson(r.data, {});
    for (const b of buckets) {
      const dayData = dayMap[b.dateKey];
      if (dayData) {
        b.tokens = (dayData.promptTokens || 0) + (dayData.completionTokens || 0);
        b.cost = dayData.cost || 0;
        b.requests = dayData.requests || 0;
      }
    }
  } else {
    const cutoff = toUtcIso(viewerPeriodStartMs(bucketCount, now, tz));
    await fillChartBucketsFromHistory(db, cutoff, tz, buckets);
  }
  return buckets.map(({ label, tokens, cost, requests }) => ({ label, tokens, cost, requests }));
}

export async function getChartData(period = "7d", viewerTimeZone = UTC_TIME_ZONE, customRange = null) {
  const tz = resolveViewerTimeZone(viewerTimeZone);
  const cacheKey = customRange
    ? `custom|${customRange.startDate}|${customRange.endDate}`
    : period;
  return withUsageReadCache("chart", cacheKey, tz, () => computeChartData(period, tz, customRange));
}


// No-op: request log is now derived from usageHistory table on read.
export async function appendRequestLog() {}

export async function getRecentLogs(limit = 200) {
  try {
    const db = await getAdapter();
    const rows = await db.all(
      `SELECT timestamp, provider, model, connectionId, promptTokens, completionTokens, status, tokens, meta FROM usageHistory ORDER BY id DESC LIMIT ?`,
      [limit],
    );
    if (!rows.length) return [];

    const connMap = {};
    try {
      const { getProviderConnections } = await import("./connectionsRepo.js");
      const connections = await getProviderConnections();
      for (const c of connections) connMap[c.id] = c.name || c.email || "";
    } catch {}

    return rows.map((r) => {
      const ts = formatServerLogDate(r.timestamp);
      const p = r.provider?.toUpperCase() || "-";
      const m = r.model || "-";
      const account = connMap[r.connectionId] || (r.connectionId ? r.connectionId.slice(0, 8) : "-");
      const tk = r.tokens ? parseJson(r.tokens, {}) : {};
      const sent = r.promptTokens ?? tk.prompt_tokens ?? "-";
      const received = r.completionTokens ?? tk.completion_tokens ?? "-";
      const base = `${ts} | ${m} | ${p} | ${account} | ${sent} | ${received} | ${r.status || "-"}`;
      return `${base}${serviceTierLogSuffix(r.meta)}`;
    });
  } catch (e) {
    console.error("[usageRepo] getRecentLogs failed:", e.message);
    return [];
  }
}

/** Dashboard calendar periods for key reports (upstream v0.6.13). */
function usageStart(period) {
  if (period === "all") return "";
  if (period === "24h") return new Date(Date.now() - PERIOD_MS["24h"]).toISOString();
  const days = { today: 1, "7d": 7, "30d": 30, "60d": 60 }[period];
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - days + 1);
  return start.toISOString();
}

export async function getKeyUsage(period = "7d", keyId = null) {
  const db = await getAdapter();
  const start = usageStart(period);
  return db.all(
    `SELECT k.id AS keyId, k.name AS keyName, COUNT(h.id) AS requests,
            COALESCE(SUM(h.promptTokens), 0) AS promptTokens,
            COALESCE(SUM(h.completionTokens), 0) AS completionTokens,
            COALESCE(SUM(h.cost), 0) AS cost, MAX(h.timestamp) AS lastUsed
     FROM apiKeys k
     LEFT JOIN usageHistory h ON h.apiKey = k.key AND h.timestamp >= ?
     ${keyId !== null ? "WHERE k.id = ?" : ""}
     GROUP BY k.id, k.name ORDER BY k.createdAt, k.id`,
    keyId !== null ? [start, keyId] : [start],
  );
}

/** Key-scoped usage summary for /api/usage/stats?keyId= (upstream v0.6.13). */
export async function getUsageStatsForKeyId(period, keyId) {
  const { getApiKeys } = await import("./apiKeysRepo.js");
  const allApiKeys = await getApiKeys();
  const selected = allApiKeys.find((k) => k.id === keyId);
  if (!selected?.key) return null;

  const db = await getAdapter();
  const start = usageStart(period);
  const filtered = await db.all(
    `SELECT timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, tokens, status
     FROM usageHistory
     WHERE apiKey = ?${start ? " AND timestamp >= ?" : ""}`,
    start ? [selected.key, start] : [selected.key],
  );

  const recentRows = await db.all(
    `SELECT timestamp, provider, model, endpoint, tokens, status FROM usageHistory
     WHERE apiKey = ? ORDER BY id DESC LIMIT 100`,
    [selected.key],
  );

  const stats = {
    totalRequests: 0,
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    totalCachedTokens: 0,
    totalCost: 0,
    byProvider: {},
    byModel: {},
    byAccount: {},
    byApiKey: {},
    byEndpoint: {},
    last10Minutes: [],
    pending: { byAccount: {}, byModel: {} },
    activeRequests: [],
    recentRequests: buildRecentRequests(recentRows),
    errorProvider: "",
  };

  const now = new Date();
  const currentMinuteStart = new Date(Math.floor(now.getTime() / 60000) * 60000);
  const bucketMap = {};
  for (let i = 0; i < 10; i++) {
    const ts = currentMinuteStart.getTime() - (9 - i) * 60 * 1000;
    bucketMap[ts] = { requests: 0, promptTokens: 0, completionTokens: 0, cost: 0 };
    stats.last10Minutes.push(bucketMap[ts]);
  }
  const tenMinutesAgo = new Date(currentMinuteStart.getTime() - 9 * 60 * 1000);
  const recent10 = await db.all(
    `SELECT timestamp, promptTokens, completionTokens, cost FROM usageHistory
     WHERE timestamp >= ? AND timestamp <= ? AND apiKey = ?`,
    [tenMinutesAgo.toISOString(), now.toISOString(), selected.key],
  );
  for (const r of recent10) {
    const minuteStart = Math.floor(new Date(r.timestamp).getTime() / 60000) * 60000;
    if (bucketMap[minuteStart]) {
      bucketMap[minuteStart].requests++;
      bucketMap[minuteStart].promptTokens += r.promptTokens || 0;
      bucketMap[minuteStart].completionTokens += r.completionTokens || 0;
      bucketMap[minuteStart].cost += r.cost || 0;
    }
  }

  for (const r of filtered) {
    const tokens = parseJson(r.tokens, {}) || {};
    const promptTokens = tokens.prompt_tokens || tokens.input_tokens || r.promptTokens || 0;
    const completionTokens = tokens.completion_tokens || tokens.output_tokens || r.completionTokens || 0;
    const cachedTokens = tokens.cached_tokens || tokens.cache_read_input_tokens || 0;
    const entryCost = r.cost || 0;
    stats.totalRequests++;
    stats.totalPromptTokens += promptTokens;
    stats.totalCompletionTokens += completionTokens;
    stats.totalCachedTokens += cachedTokens;
    stats.totalCost += entryCost;
  }

  return stats;
}

import { getAdapter } from "../driver.js";
import { parseJson } from "../helpers/jsonCol.js";

const PERIOD_MS = { "24h": 86400000, "7d": 604800000, "30d": 2592000000, "60d": 5184000000 };
const RECENT_REQUEST_LIMIT = 20;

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
  const timeClause = start ? "AND h.timestamp >= ?" : "";
  const params = start ? [start] : [];
  if (keyId !== null) params.push(keyId);
  return db.all(
    `SELECT k.id AS keyId, k.name AS keyName, COUNT(h.id) AS requests,
            COALESCE(SUM(h.promptTokens), 0) AS promptTokens,
            COALESCE(SUM(h.completionTokens), 0) AS completionTokens,
            COALESCE(SUM(h.cost), 0) AS cost, MAX(h.timestamp) AS lastUsed
     FROM apiKeys k
     LEFT JOIN usageHistory h ON h.apiKey = k.key ${timeClause}
     ${keyId !== null ? "WHERE k.id = ?" : ""}
     GROUP BY k.id, k.name ORDER BY k.createdAt, k.id`,
    keyId !== null ? (start ? [start, keyId] : [keyId]) : params,
  );
}

function buildRecentRequests(rows) {
  const seen = new Set();
  const recent = [];
  for (const row of rows) {
    const tokens = parseJson(row.tokens, {}) || {};
    const promptTokens = tokens.prompt_tokens || tokens.input_tokens || row.promptTokens || 0;
    const completionTokens = tokens.completion_tokens || tokens.output_tokens || row.completionTokens || 0;
    if (promptTokens === 0 && completionTokens === 0) continue;
    const minute = row.timestamp ? row.timestamp.slice(0, 16) : "";
    const key = `${row.model}|${row.provider || ""}|${promptTokens}|${completionTokens}|${minute}`;
    if (seen.has(key)) continue;
    seen.add(key);
    recent.push({
      timestamp: row.timestamp,
      model: row.model,
      provider: row.provider || "",
      promptTokens,
      completionTokens,
      cachedTokens: tokens.cached_tokens || tokens.cache_read_input_tokens || 0,
      status: row.status || "ok",
    });
    if (recent.length === RECENT_REQUEST_LIMIT) break;
  }
  return recent;
}

/** Key-scoped usage summary for /api/usage/stats?keyId= (upstream v0.6.13 API). */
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
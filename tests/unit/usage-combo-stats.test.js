import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { createPostgresAdapter } from "@/lib/db/adapters/postgresAdapter.js";
import { runMigrationOnce } from "@/lib/db/migrate.js";
import { aggregateUsageStatsSince } from "@/lib/db/usageHistoryAggregate.js";
import { stringifyJson } from "@/lib/db/helpers/jsonCol.js";

let tempDir;
const originalDataDir = process.env.DATA_DIR;
const originalDatabaseUrl = process.env.DATABASE_URL;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-combo-stats-"));
  process.env.DATA_DIR = tempDir;
  if (originalDatabaseUrl !== undefined) delete process.env.DATABASE_URL;
  delete global._dbAdapter;
  vi.resetModules();
});

afterEach(() => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
});

describe("Usage stats byCombo across all three read paths", () => {
  it("aggregates byCombo across daily (all), live (24h), and SQL aggregate (non-UTC 7d) paths", async () => {
    const dbMod = await import("@/lib/db/index.js");
    await dbMod.initDb();

    const now = new Date();
    const ts1 = new Date(now.getTime() - 120_000).toISOString();
    const ts2 = new Date(now.getTime() - 60_000).toISOString();
    const ts3 = new Date(now.getTime() - 30_000).toISOString();

    await dbMod.saveRequestUsage({
      provider: "openai",
      model: "gpt-4o",
      connectionId: "c1",
      apiKey: "sk-key-1",
      endpoint: "/v1/chat/completions",
      combo: "coding-fast",
      timestamp: ts1,
      tokens: { prompt_tokens: 100, completion_tokens: 50 },
      status: "ok",
    });

    await dbMod.saveRequestUsage({
      provider: "anthropic",
      model: "claude-sonnet",
      connectionId: "c2",
      apiKey: "sk-key-1",
      endpoint: "/v1/messages",
      combo: "coding-fast",
      timestamp: ts2,
      tokens: { prompt_tokens: 200, completion_tokens: 80 },
      status: "ok",
    });

    await dbMod.saveRequestUsage({
      provider: "openai",
      model: "gpt-4o",
      connectionId: "c1",
      apiKey: "sk-key-1",
      endpoint: "/v1/responses",
      combo: null,
      timestamp: ts3,
      tokens: { prompt_tokens: 40, completion_tokens: 20 },
      status: "ok",
    });

    const [dailyStats, liveStats, sqlStats] = await Promise.all([
      dbMod.getUsageStats("all", "UTC"),
      dbMod.getUsageStats("24h", "UTC"),
      dbMod.getUsageStats("7d", "Asia/Ho_Chi_Minh"),
    ]);

    for (const stats of [dailyStats, liveStats, sqlStats]) {
      expect(stats.byCombo).toBeDefined();
      const fastOpenAI = stats.byCombo["coding-fast|gpt-4o|openai"];
      const fastAnthropic = stats.byCombo["coding-fast|claude-sonnet|anthropic"];
      const directOpenAI = stats.byCombo["__direct__|gpt-4o|openai"];

      expect(fastOpenAI).toMatchObject({
        combo: "coding-fast",
        comboName: "coding-fast",
        rawModel: "gpt-4o",
        requests: 1,
        promptTokens: 100,
        completionTokens: 50,
      });
      expect(fastAnthropic).toMatchObject({
        combo: "coding-fast",
        comboName: "coding-fast",
        rawModel: "claude-sonnet",
        requests: 1,
        promptTokens: 200,
        completionTokens: 80,
      });
      expect(directOpenAI).toMatchObject({
        combo: null,
        comboName: "Direct / No Combo",
        rawModel: "gpt-4o",
        requests: 1,
        promptTokens: 40,
        completionTokens: 20,
      });
    }
  });

  it("maps legacy usageDaily rows without byCombo into Direct / No Combo", async () => {
    const dbMod = await import("@/lib/db/index.js");
    const { getAdapter } = await import("@/lib/db/driver.js");
    await dbMod.initDb();
    const adapter = await getAdapter();

    await adapter.run(
      `INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`,
      [
        "2026-12-01",
        stringifyJson({
          requests: 3,
          promptTokens: 300,
          completionTokens: 150,
          cachedTokens: 0,
          cost: 0.12,
          byProvider: { openai: { requests: 3, promptTokens: 300, completionTokens: 150, cachedTokens: 0, cost: 0.12 } },
          byModel: {
            "gpt-4o|openai": { requests: 3, promptTokens: 300, completionTokens: 150, cachedTokens: 0, cost: 0.12, rawModel: "gpt-4o", provider: "openai" },
          },
          byAccount: {},
          byApiKey: {},
          byEndpoint: {},
        }),
      ],
    );

    const stats = await dbMod.getUsageStats("all", "UTC");
    expect(stats.byCombo["__direct__|gpt-4o|openai"]).toMatchObject({
      combo: null,
      comboName: "Direct / No Combo",
      rawModel: "gpt-4o",
      requests: 3,
      promptTokens: 300,
      completionTokens: 150,
    });
  });

  it("aggregates byCombo on Postgres (PGlite) merging NULL and empty string into Direct / No Combo", async () => {
    const pglite = new PGlite();
    await pglite.waitReady;
    const pgDb = await createPostgresAdapter({
      query: async (sql, params = []) => pglite.query(sql, params),
    });

    try {
      await runMigrationOnce(pgDb);
      const t1 = "2026-12-24T01:00:00.000Z";
      const t2 = "2026-12-24T02:00:00.000Z";
      const t3 = "2026-12-24T03:00:00.000Z";

      await pgDb.run(
        `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, combo, promptTokens, completionTokens, cost, status, tokens, meta)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [t1, "openai", "gpt-4o", "c1", null, "/v1/chat/completions", "my-combo", 50, 25, 0.05, "ok", stringifyJson({}), stringifyJson({})],
      );
      await pgDb.run(
        `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, combo, promptTokens, completionTokens, cost, status, tokens, meta)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [t2, "openai", "gpt-4o", "c1", null, "/v1/chat/completions", null, 30, 15, 0.03, "ok", stringifyJson({}), stringifyJson({})],
      );
      await pgDb.run(
        `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, combo, promptTokens, completionTokens, cost, status, tokens, meta)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [t3, "openai", "gpt-4o", "c1", null, "/v1/chat/completions", "", 20, 10, 0.02, "ok", stringifyJson({}), stringifyJson({})],
      );

      const stats = {
        totalPromptTokens: 0,
        totalCompletionTokens: 0,
        totalCachedTokens: 0,
        totalCost: 0,
        byProvider: {},
        byModel: {},
        byAccount: {},
        byApiKey: {},
        byEndpoint: {},
        byCombo: {},
      };

      await aggregateUsageStatsSince(pgDb, "2026-12-24T00:00:00.000Z", {
        stats,
        connectionMap: {},
        providerNodeNameMap: {},
        apiKeyMap: {},
      });

      expect(stats.byCombo["my-combo|gpt-4o|openai"]).toMatchObject({
        combo: "my-combo",
        comboName: "my-combo",
        requests: 1,
        promptTokens: 50,
        completionTokens: 25,
      });
      expect(stats.byCombo["__direct__|gpt-4o|openai"]).toMatchObject({
        combo: null,
        comboName: "Direct / No Combo",
        requests: 2,
        promptTokens: 50,
        completionTokens: 25,
      });
    } finally {
      try { await pgDb.close?.(); } catch {}
      try { await pglite.close?.(); } catch {}
    }
  });
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import {
  buildRequestDetail,
  formatDoneLine,
  serviceTierBadgeLabel,
  normalizePersistedServiceTier,
} from "../../open-sse/handlers/chatCore/requestDetail.js";
/** Mirror of RequestLogger.parseRequestLogLine (kept in test to avoid JSX imports in node vitest). */
function parseRequestLogLine(log) {
  const parts = String(log || "").split(" | ");
  if (parts.length < 7) return null;
  const tierPart = parts.length >= 8 ? parts[7] : "";
  const tierMatch = typeof tierPart === "string" && tierPart.startsWith("tier=") ? tierPart.slice(5) : "";
  const tierLabel = tierMatch === "fast" || tierMatch === "ultrafast" ? tierMatch : null;
  return { status: parts[6], tierLabel };
}

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-tier-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("formatDoneLine service tier", () => {
  const base = { usage: { prompt_tokens: 10, completion_tokens: 5 }, latency: { total: 120 } };

  it("appends tier=fast for priority", () => {
    expect(formatDoneLine({ ...base, serviceTier: "priority" })).toContain("tier=fast");
  });

  it("appends tier=ultrafast for ultrafast", () => {
    expect(formatDoneLine({ ...base, serviceTier: "ultrafast" })).toContain("tier=ultrafast");
  });

  it("omits tier for standard / unset", () => {
    const line = formatDoneLine(base);
    expect(line).not.toContain("tier=");
    expect(formatDoneLine({ ...base, serviceTier: "flex" })).not.toContain("tier=");
  });
});

describe("serviceTierBadgeLabel", () => {
  it.each([
    ["priority", "fast"],
    ["ultrafast", "ultrafast"],
    ["flex", null],
    [undefined, null],
  ])("maps %s to %s", (input, expected) => {
    expect(serviceTierBadgeLabel(input)).toBe(expected);
  });
});

describe("usageRepo serviceTier persistence", () => {
  it("stores meta.serviceTier and round-trips through history, stats, and logs", async () => {
    const ts = new Date().toISOString();
    await db.saveRequestUsage({
      provider: "codex",
      model: "gpt-5.3-codex",
      connectionId: "conn-tier-1",
      tokens: { prompt_tokens: 11, completion_tokens: 4 },
      timestamp: ts,
      status: "ok",
      serviceTier: "ultrafast",
    });

    const history = await db.getUsageHistory({ limit: 5 });
    const row = history.find((r) => r.model === "gpt-5.3-codex");
    expect(row?.serviceTier).toBe("ultrafast");

    const stats = await db.getUsageStats("24h");
    const recent = stats.recentRequests.find((r) => r.model === "gpt-5.3-codex");
    expect(recent?.serviceTier).toBe("ultrafast");

    const logs = await db.getRecentLogs(10);
    const withTier = logs.find((line) => line.includes("gpt-5.3-codex"));
    expect(withTier).toMatch(/\| tier=ultrafast$/);
  });

  it("backfills meta.serviceTier when dedup hits an existing row", async () => {
    const ts = new Date().toISOString();
    await db.saveRequestUsage({
      provider: "codex",
      model: "gpt-dedup-tier",
      connectionId: "conn-dedup",
      tokens: { prompt_tokens: 7, completion_tokens: 2 },
      timestamp: ts,
      status: "ok",
    });
    await db.saveRequestUsage({
      provider: "codex",
      model: "gpt-dedup-tier",
      connectionId: "conn-dedup",
      tokens: { prompt_tokens: 7, completion_tokens: 2 },
      timestamp: ts,
      status: "ok",
      serviceTier: "priority",
    });

    const history = await db.getUsageHistory({ limit: 10 });
    const row = history.find((r) => r.model === "gpt-dedup-tier");
    expect(row?.serviceTier).toBe("priority");
  });

  it("getRecentLogs stays compatible without tier (7-part core)", async () => {
    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4o-mini",
      connectionId: "conn-plain",
      tokens: { prompt_tokens: 3, completion_tokens: 1 },
      status: "ok",
    });

    const logs = await db.getRecentLogs(20);
    const plain = logs.find((line) => line.includes("gpt-4o-mini"));
    expect(plain).toBeTruthy();
    const parsed = parseRequestLogLine(plain);
    expect(parsed?.tierLabel).toBeNull();
    expect(parsed?.status).toBe("ok");
  });
});

describe("buildRequestDetail serviceTier", () => {
  it.each([
    ["ultrafast", "ultrafast"],
    ["priority", "priority"],
  ])("preserves base serviceTier %s", (input, expected) => {
    const detail = buildRequestDetail(
      { provider: "openai", model: "gpt-5", serviceTier: input },
      { endpoint: null },
    );
    expect(detail.serviceTier).toBe(expected);
  });

  it.each([undefined, "flex"])("omits unsupported base serviceTier %s", (input) => {
    const detail = buildRequestDetail(
      { provider: "openai", model: "gpt-5", serviceTier: input },
      { endpoint: null },
    );
    expect(detail.serviceTier).toBeUndefined();
    expect("serviceTier" in detail).toBe(false);
  });
});

describe("normalizePersistedServiceTier", () => {
  it("keeps only priority and ultrafast", () => {
    expect(normalizePersistedServiceTier("priority")).toBe("priority");
    expect(normalizePersistedServiceTier("ultrafast")).toBe("ultrafast");
    expect(normalizePersistedServiceTier("fast")).toBeUndefined();
  });
});

describe("UI tier badge helpers", () => {
  it("parseRequestLogLine reads optional trailing tier field", () => {
    const oldRow = "2026-01-01 | m | P | acct | 1 | 2 | 200 OK";
    const newRow = "2026-01-01 | m | P | acct | 1 | 2 | 200 OK | tier=fast";
    expect(parseRequestLogLine(oldRow)?.tierLabel).toBeNull();
    expect(parseRequestLogLine(newRow)?.tierLabel).toBe("fast");
  });

  it("badge labels only render for priority and ultrafast", () => {
    expect(serviceTierBadgeLabel("flex")).toBeNull();
    expect(serviceTierBadgeLabel("priority")).toBe("fast");
    expect(serviceTierBadgeLabel("ultrafast")).toBe("ultrafast");
  });
});

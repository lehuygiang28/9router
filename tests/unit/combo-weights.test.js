import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { getRotatedModels, handleComboChat, resetComboRotation } from "../../open-sse/services/combo.js";
import {
  parseModelWeights,
  realignWeights,
} from "../../open-sse/services/comboWeights.js";

const A = "provider/model-a";
const B = "provider/model-b";
const C = "provider/model-c";

const firstChoices = (count, ...args) =>
  Array.from({ length: count }, () => getRotatedModels(...args)[0]);

describe("combo round-robin shares", () => {
  beforeEach(() => {
    resetComboRotation();
  });

  it("picks a 5/1/1 combo in the smooth weighted order", () => {
    const picks = firstChoices(7, [A, B, C], "weighted", "round-robin", 1, [5, null, null]);

    expect(picks).toEqual([A, A, B, A, C, A, A]);
    expect(picks.filter((m) => m === A)).toHaveLength(5);
    expect(picks.filter((m) => m === B)).toHaveLength(1);
    expect(picks.filter((m) => m === C)).toHaveLength(1);
  });

  it("keeps the plain rotation when no model has a share", () => {
    const plain = firstChoices(6, [A, B, C], "plain", "round-robin");
    resetComboRotation();
    const allNull = firstChoices(6, [A, B, C], "plain", "round-robin", 1, [null, null, null]);
    resetComboRotation();
    const allOne = firstChoices(6, [A, B, C], "plain", "round-robin", 1, [1, 1, 1]);

    expect(plain).toEqual([A, B, C, A, B, C]);
    expect(allNull).toEqual(plain);
    expect(allOne).toEqual(plain);
  });

  it("returns the original list on every fallback call", () => {
    const models = [A, B, C];
    for (let i = 0; i < 3; i++) {
      expect(getRotatedModels(models, "fb", "fallback", 1, [5, null, null])).toEqual(models);
    }
  });

  it("holds the weighted pick for the sticky limit, then moves the cursor", () => {
    const picks = firstChoices(6, [A, B], "sticky", "round-robin", 2, [2, null]);

    expect(picks).toEqual([A, A, B, B, A, A]);
  });

  it("returns each model once with the weighted pick first", () => {
    for (let i = 0; i < 7; i++) {
      const list = getRotatedModels([A, B, C], "once", "round-robin", 1, [5, null, null]);
      expect(list).toHaveLength(3);
      expect(new Set(list)).toEqual(new Set([A, B, C]));
      const rest = list.slice(1);
      expect(rest).toEqual([A, B, C].filter((m) => m !== list[0]));
    }
  });

  it("aligns shares to combo members and keeps adapter models after them", () => {
    const adapter = "pool/vision";
    const lists = Array.from({ length: 3 }, () =>
      getRotatedModels([adapter, A, B], "adapter", "round-robin", 1, [2, null], [A, B]));

    expect(lists.map((l) => l[0])).toEqual([A, B, A]);
    for (const list of lists) expect(list[list.length - 1]).toBe(adapter);
  });

  it("picks a ×-2 model half as often as a model with no number", () => {
    const halfOrder = [B, A, B, B, A, B, B, A, B, B, A, B];

    expect(firstChoices(12, [A, B], "neg", "round-robin", 1, [-2, null])).toEqual(halfOrder);
    resetComboRotation();
    expect(firstChoices(12, [A, B], "half", "round-robin", 1, [0.5, null])).toEqual(halfOrder);
  });

  it("picks a ×-2 model 100 times in 300 round-robin turns", () => {
    const picks = firstChoices(300, [A, B], "neg300", "round-robin", 1, [-2, null]);

    expect(picks.filter((m) => m === A)).toHaveLength(100);
    expect(picks.filter((m) => m === B)).toHaveLength(200);
  });

  it("keeps the original order on fallback with a ×-2 model", () => {
    for (let i = 0; i < 3; i++) {
      expect(getRotatedModels([A, B], "fb-neg", "fallback", 1, [-2, null])).toEqual([A, B]);
    }
  });

  it("restarts the cursor when the shares change", () => {
    firstChoices(1, [A, B, C], "change", "round-robin", 1, [5, null, null]);
    const afterChange = firstChoices(3, [A, B, C], "change", "round-robin", 1, [null, null, 3]);

    expect(afterChange).toEqual([C, A, C]);
  });

  it("sends round-robin traffic by share through handleComboChat", async () => {
    const tried = [];
    const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: "hi" }, finish_reason: "stop" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    const log = { info() {}, warn() {} };
    for (let i = 0; i < 4; i++) {
      await handleComboChat({
        body: { messages: [{ role: "user", content: "hi" }] },
        models: [A, B],
        handleSingleModel: async (_b, m) => { tried.push(m); return ok(); },
        log,
        comboName: "chat",
        comboStrategy: "round-robin",
        modelWeights: [3, null],
      });
    }

    expect(tried).toEqual([A, A, B, A]);
  });

  it("keeps the weighted model first when it can read the request", async () => {
    const noVision = "opencode-go/deepseek-v4-pro";
    const vision = "opencode-go/mimo-v2.5";
    const tried = [];
    const ok = () => new Response("ok", { status: 200, headers: { "Content-Type": "text/plain" } });
    const log = { info() {}, warn() {} };

    await handleComboChat({
      body: { messages: [{ role: "user", content: "hi" }] },
      models: [noVision, vision],
      handleSingleModel: async (_b, m) => { tried.push(m); return ok(); },
      log,
      comboName: "text-share",
      comboStrategy: "round-robin",
      modelWeights: [5, null],
    });

    expect(tried).toEqual([noVision]);
  });

  it("tries a model that can see an image before a heavier model that cannot", async () => {
    const noVision = "opencode-go/deepseek-v4-pro";
    const vision = "opencode-go/mimo-v2.5";
    const tried = [];
    const ok = () => new Response("ok", { status: 200, headers: { "Content-Type": "text/plain" } });
    const log = { info() {}, warn() {} };

    await handleComboChat({
      body: {
        messages: [{
          role: "user",
          content: [{ type: "image_url", image_url: { url: "data:image/png;base64,aa" } }],
        }],
      },
      models: [noVision, vision],
      handleSingleModel: async (_b, m) => { tried.push(m); return ok(); },
      log,
      comboName: "vision-share",
      comboStrategy: "round-robin",
      modelWeights: [5, null],
    });

    expect(tried).toEqual([vision]);
  });
});

describe("combo share helpers", () => {
  it("rejects bad weights and stores 1 as no share", () => {
    const models = [A, B];

    expect(parseModelWeights(models, [0, null]).ok).toBe(false);
    expect(parseModelWeights(models, [101, null]).ok).toBe(false);
    expect(parseModelWeights(models, ["abc", null]).ok).toBe(false);
    expect(parseModelWeights(models, [2]).ok).toBe(false);
    expect(parseModelWeights(models, [1, null])).toEqual({ ok: true, value: null });
    expect(parseModelWeights(models, [1, 2.5])).toEqual({ ok: true, value: [null, 2.5] });
    expect(parseModelWeights(models, null)).toEqual({ ok: true, value: null });
    expect(parseModelWeights(models, undefined)).toEqual({ ok: true, value: undefined });
  });

  it("stores a negative multiplier and rejects one that would mean more often", () => {
    const models = [A, B];

    expect(parseModelWeights(models, [-0.5, null]).ok).toBe(false);
    expect(parseModelWeights(models, [-101, null]).ok).toBe(false);
    expect(parseModelWeights(models, [-1, 2])).toEqual({ ok: true, value: [null, 2] });
    expect(parseModelWeights(models, [-2, null])).toEqual({ ok: true, value: [-2, null] });
  });

  it("keeps a share through reorder and drops it with the model", () => {
    expect(realignWeights([A, B, C], [null, 2, null], [B, C, A])).toEqual([2, null, null]);
    expect(realignWeights([A, B, C], [null, 2, null], [A, C])).toBeNull();
    expect(realignWeights([A, B, C], [3, 2, null], [A, C])).toEqual([3, null]);
    expect(realignWeights([A, B, C], [null, -2, null], [B, C, A])).toEqual([-2, null, null]);
  });
});

describe("combo share persistence", () => {
  let tempDir;
  const originalDataDir = process.env.DATA_DIR;

  async function boot() {
    delete global._dbAdapter;
    vi.resetModules();
    const db = await import("@/lib/db/index.js");
    const { getAdapter } = await import("@/lib/db/driver.js");
    return { db, adapter: await getAdapter() };
  }

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-combo-weights-"));
    process.env.DATA_DIR = tempDir;
  });

  afterEach(() => {
    try { global._dbAdapter?.instance?.close?.(); } catch {}
    delete global._dbAdapter;
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    if (originalDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = originalDataDir;
  });

  it("adds the column to an existing combos table and reads old rows as no share", async () => {
    fs.mkdirSync(path.join(tempDir, "db"), { recursive: true });
    const raw = new DatabaseSync(path.join(tempDir, "db", "data.sqlite"));
    raw.exec(`CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    raw.exec(`INSERT INTO _meta(key, value) VALUES ('schemaVersion', '1'), ('backupSchemaVersion', '2')`);
    raw.exec(`CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, kind TEXT, models TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL)`);
    raw.prepare(`INSERT INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`)
      .run("c1", "old", null, JSON.stringify([A, B]), "2026-09-01T00:00:00.000Z", "2026-09-01T00:00:00.000Z");
    raw.close();

    const { db, adapter } = await boot();

    expect((await adapter.all(`PRAGMA table_info(combos)`)).map((c) => c.name)).toContain("modelWeights");
    expect(await db.getComboByName("old")).toMatchObject({ models: [A, B], modelWeights: null });
  });

  it("keeps shares when only models are saved, and stores no share as SQL NULL", async () => {
    const { db, adapter } = await boot();
    const created = await db.createCombo({ name: "rr", models: [A, B, C], modelWeights: [null, 2, null] });
    expect((await db.getComboByName("rr")).modelWeights).toEqual([null, 2, null]);

    await db.updateCombo(created.id, { models: [C, B] });
    expect((await db.getComboByName("rr")).modelWeights).toEqual([null, 2]);

    await db.updateCombo(created.id, { name: "rr2" });
    expect((await db.getComboByName("rr2")).modelWeights).toEqual([null, 2]);

    await db.updateCombo(created.id, { models: [C] });
    expect((await db.getComboByName("rr2")).modelWeights).toBeNull();
    expect((await adapter.get(`SELECT modelWeights FROM combos WHERE id = ?`, [created.id])).modelWeights).toBeNull();
  });

  it("round-trips shares through export and import and refuses bad shares", async () => {
    const { db } = await boot();
    await db.createCombo({ name: "rr", models: [A, B], modelWeights: [3, null] });
    await db.createCombo({ name: "plain", models: [A, B] });
    const dump = await db.exportDb();
    expect(dump.combos.find((c) => c.name === "rr").modelWeights).toEqual([3, null]);

    await db.importDb(dump);
    expect((await db.getComboByName("rr")).modelWeights).toEqual([3, null]);
    expect((await db.getComboByName("plain")).modelWeights).toBeNull();

    const older = { ...dump, combos: dump.combos.map(({ modelWeights, ...rest }) => rest) };
    await db.importDb(older);
    expect((await db.getComboByName("rr")).modelWeights).toBeNull();

    const bad = { ...dump, combos: [{ ...dump.combos[0], modelWeights: [500, null] }] };
    await expect(db.importDb(bad)).rejects.toThrow(/combos/);
    expect((await db.getCombos()).length).toBe(2);
  });

  it("rejects a multiplier list that does not match the models being saved", async () => {
    const { db } = await boot();
    const created = await db.createCombo({ name: "rr", models: [A, B], modelWeights: [2, null] });

    await expect(db.updateCombo(created.id, { modelWeights: [2] })).rejects.toThrow(/2 entries/);
    await expect(db.updateCombo(created.id, { models: null, modelWeights: [2, null] })).rejects.toThrow(/array/);

    const saved = await db.getComboByName("rr");
    expect(saved.models).toEqual([A, B]);
    expect(saved.modelWeights).toEqual([2, null]);
  });

  it("clears multipliers when the model list is emptied", async () => {
    const { db, adapter } = await boot();
    const created = await db.createCombo({ name: "rr", models: [A, B], modelWeights: [2, null] });
    await db.updateCombo(created.id, { models: [] });
    expect((await db.getComboByName("rr")).models).toEqual([]);
    expect((await db.getComboByName("rr")).modelWeights).toBeNull();
    expect((await adapter.get(`SELECT modelWeights FROM combos WHERE id = ?`, [created.id])).modelWeights).toBeNull();
  });

  it("rolls back a legacy import that contains a bad multiplier", async () => {
    fs.writeFileSync(path.join(tempDir, "db.json"), JSON.stringify({
      combos: [
        { id: "ok", name: "ok", models: [A, B], modelWeights: [2, null], createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z" },
        { id: "bad", name: "bad", models: [A, B], modelWeights: [500, null], createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z" },
      ],
    }));
    const { db } = await boot();
    expect(await db.getCombos()).toEqual([]);
    expect(fs.existsSync(path.join(tempDir, "db", ".migrated-from-json"))).toBe(false);
  });
});

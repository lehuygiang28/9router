import { describe, it, expect, beforeEach } from "vitest";

import { getRotatedModels, handleComboChat, resetComboRotation } from "../../open-sse/services/combo.js";
import {
  sharePercents,
  weightForPercent,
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
});

describe("combo share helpers", () => {
  it("derives percents that sum to 100", () => {
    expect(sharePercents([2, null, null])).toEqual([50, 25, 25]);
    expect(sharePercents([null, null, null])).toEqual([34, 33, 33]);
  });

  it("turns a percent into a two-decimal multiplier", () => {
    const weight = weightForPercent(30, 2);

    expect(weight).toBe(0.86);
    expect(Math.abs(sharePercents([weight, null, null])[0] - 30)).toBeLessThan(1);
    expect(weightForPercent(50, 1)).toBeNull();
  });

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

  it("keeps a share through reorder and drops it with the model", () => {
    expect(realignWeights([A, B, C], [null, 2, null], [B, C, A])).toEqual([2, null, null]);
    expect(realignWeights([A, B, C], [null, 2, null], [A, C])).toBeNull();
    expect(realignWeights([A, B, C], [3, 2, null], [A, C])).toEqual([3, null]);
  });
});

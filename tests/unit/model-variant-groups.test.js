import { describe, expect, it } from "vitest";
import {
  groupModelsForVariantUI,
  filterVariantModelGroups,
  parseModelIdVariants,
  variantPillLabel,
  variantPillKey,
} from "../../src/shared/utils/modelVariantGroups.js";
import { parseSearchQuery, matchesSearch } from "../../src/shared/utils/modelSearchFilter.js";

const SAMPLE_MODELS = [
  { id: "cx/gpt-6.2-sol", name: "GPT 6.2 Sol", value: "cx/gpt-6.2-sol" },
  { id: "cx/gpt-6.2-sol[1m]", name: "GPT 6.2 Sol (extended context)", value: "cx/gpt-6.2-sol[1m]" },
  { id: "cx/gpt-6.2-sol[fast]", name: "GPT 6.2 Sol (Fast)", value: "cx/gpt-6.2-sol[fast]" },
  { id: "cx/gpt-6.2-sol[ultrafast]", name: "GPT 6.2 Sol (Ultrafast)", value: "cx/gpt-6.2-sol[ultrafast]" },
  { id: "cx/gpt-6.2-sol[1m][fast]", name: "GPT 6.2 Sol (extended context) (Fast)", value: "cx/gpt-6.2-sol[1m][fast]" },
  { id: "cx/gpt-5.6-sol-review", name: "GPT 5.6 Sol Review", value: "cx/gpt-5.6-sol-review" },
];

describe("model variant groups", () => {
  it("parses stacked variant suffixes on provider-prefixed ids", () => {
    expect(parseModelIdVariants("cx/gpt-6.2-sol[1m][fast]")).toEqual({
      baseId: "cx/gpt-6.2-sol",
      oneM: true,
      fast: true,
      ultrafast: false,
    });
    expect(variantPillKey({ oneM: true, fast: true, ultrafast: false })).toBe("1m-fast");
    expect(variantPillLabel("1m-fast")).toBe("1M·Fast");
  });

  it("groups models under a base row with ordered pills", () => {
    const { groups, ungrouped } = groupModelsForVariantUI(SAMPLE_MODELS);
    expect(ungrouped).toHaveLength(1);
    expect(ungrouped[0].id).toContain("-review");
    expect(groups).toHaveLength(1);
    expect(groups[0].baseModel.id).toBe("cx/gpt-6.2-sol");
    expect(groups[0].pills.map((pill) => pill.pillLabel)).toEqual(["1M", "Fast", "Ultra", "1M·Fast"]);
  });

  it("keeps review models as plain ungrouped entries", () => {
    const { ungrouped } = groupModelsForVariantUI(SAMPLE_MODELS);
    expect(ungrouped.some((model) => model.id.includes("review"))).toBe(true);
  });

  it("filters groups by search while keeping all pills when the base matches", () => {
    const grouped = groupModelsForVariantUI(SAMPLE_MODELS);
    const parsed = parseSearchQuery("6.2");
    const filtered = filterVariantModelGroups(grouped, parsed, matchesSearch);
    expect(filtered.groups).toHaveLength(1);
    expect(filtered.groups[0].pills).toHaveLength(4);
  });

  it("never duplicates a variant as both base chip and pill when searching tier tokens", () => {
    const grouped = groupModelsForVariantUI(SAMPLE_MODELS);
    for (const term of ["ultrafast", "fast", "1m"]) {
      const parsed = parseSearchQuery(term);
      const filtered = filterVariantModelGroups(grouped, parsed, matchesSearch);
      expect(filtered.groups).toHaveLength(1);
      const group = filtered.groups[0];
      expect(group.baseModel.id).toBe("cx/gpt-6.2-sol");
      const pillValues = group.pills.map((pill) => pill.model.value);
      expect(pillValues).not.toContain(group.baseModel.value);
      expect(new Set(pillValues).size).toBe(pillValues.length);
    }
  });

  it("shows only matching pills when the base name does not match", () => {
    const grouped = groupModelsForVariantUI(SAMPLE_MODELS);
    const parsed = parseSearchQuery("ultrafast");
    const filtered = filterVariantModelGroups(grouped, parsed, matchesSearch);
    expect(filtered.groups).toHaveLength(1);
    expect(filtered.groups[0].pills.map((pill) => pill.pillLabel)).toEqual(["Ultra"]);
  });
});
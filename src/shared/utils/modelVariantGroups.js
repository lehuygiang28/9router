const TRAILING_TAG = /\[([^\]]+)\]$/i;

function splitModelRef(modelId) {
  if (typeof modelId !== "string") return { prefix: "", local: modelId };
  const slash = modelId.lastIndexOf("/");
  if (slash === -1) return { prefix: "", local: modelId };
  return { prefix: modelId.slice(0, slash + 1), local: modelId.slice(slash + 1) };
}

export function parseModelIdVariants(modelId) {
  if (typeof modelId !== "string") {
    return { baseId: modelId, oneM: false, fast: false, ultrafast: false };
  }
  const { prefix, local } = splitModelRef(modelId);
  let id = local;
  let oneM = false;
  let fast = false;
  let ultrafast = false;
  for (;;) {
    const match = id.match(TRAILING_TAG);
    if (!match) break;
    const tag = match[1];
    if (/^1m$/i.test(tag)) {
      oneM = true;
      id = id.slice(0, -match[0].length);
      continue;
    }
    if (/^fast$/i.test(tag)) {
      fast = true;
      id = id.slice(0, -match[0].length);
      continue;
    }
    if (/^ultrafast$/i.test(tag)) {
      ultrafast = true;
      id = id.slice(0, -match[0].length);
      continue;
    }
    break;
  }
  return { baseId: prefix ? `${prefix}${id}` : id, oneM, fast, ultrafast };
}

export function variantPillKey(flags) {
  const { oneM, fast, ultrafast } = flags;
  if (fast && ultrafast) return null;
  if (oneM && fast) return "1m-fast";
  if (oneM && ultrafast) return "1m-ultra";
  if (oneM && !fast && !ultrafast) return "1m";
  if (!oneM && fast && !ultrafast) return "fast";
  if (!oneM && ultrafast && !fast) return "ultra";
  if (!oneM && !fast && !ultrafast) return "base";
  return null;
}

export function variantPillLabel(pillKey) {
  if (pillKey === "1m") return "1M";
  if (pillKey === "fast") return "Fast";
  if (pillKey === "ultra") return "Ultra";
  if (pillKey === "1m-fast") return "1M·Fast";
  if (pillKey === "1m-ultra") return "1M·Ultra";
  return null;
}

const PILL_SORT_ORDER = ["1m", "fast", "ultra", "1m-fast", "1m-ultra"];

function modelLocalId(model) {
  if (!model?.id || typeof model.id !== "string") return "";
  const slash = model.id.lastIndexOf("/");
  return slash === -1 ? model.id : model.id.slice(slash + 1);
}

export function isVariantGroupCandidate(model) {
  if (!model?.id || model.isPlaceholder) return false;
  if (model.quotaFamily === "review") return false;
  const localId = modelLocalId(model);
  if (localId.includes("-review")) return false;
  const key = variantPillKey(parseModelIdVariants(model.id));
  return key === "base" || key === "1m" || key === "fast" || key === "ultra" || key === "1m-fast" || key === "1m-ultra";
}

export function groupModelsForVariantUI(models) {
  const groupMap = new Map();
  const ungrouped = [];

  for (const model of models) {
    if (!isVariantGroupCandidate(model)) {
      ungrouped.push(model);
      continue;
    }
    const flags = parseModelIdVariants(model.id);
    const pillKey = variantPillKey(flags);
    if (!pillKey) {
      ungrouped.push(model);
      continue;
    }
    if (!groupMap.has(flags.baseId)) {
      groupMap.set(flags.baseId, { baseId: flags.baseId, variants: [] });
    }
    groupMap.get(flags.baseId).variants.push({
      pillKey,
      pillLabel: pillKey === "base" ? null : variantPillLabel(pillKey),
      model,
    });
  }

  const groups = [];
  for (const group of groupMap.values()) {
    if (group.variants.length < 2) {
      ungrouped.push(...group.variants.map((entry) => entry.model));
      continue;
    }
    group.variants.sort((a, b) => {
      const ai = a.pillKey === "base" ? -1 : PILL_SORT_ORDER.indexOf(a.pillKey);
      const bi = b.pillKey === "base" ? -1 : PILL_SORT_ORDER.indexOf(b.pillKey);
      return ai - bi;
    });
    const baseEntry = group.variants.find((entry) => entry.pillKey === "base")
      || group.variants[0];
    group.baseModel = baseEntry.model;
    group.pills = group.variants.filter((entry) => entry.pillKey !== "base");
    groups.push(group);
  }

  groups.sort((a, b) => (a.baseModel.name || a.baseId).localeCompare(b.baseModel.name || b.baseId));
  return { groups, ungrouped };
}

function modelSearchTarget(model) {
  return {
    id: model.id,
    name: model.name,
    value: model.value,
  };
}

export function filterVariantModelGroups({ groups, ungrouped }, parsedQuery, matchesSearch) {
  if (!parsedQuery?.isEmpty) {
    const filteredUngrouped = ungrouped.filter((model) => matchesSearch(modelSearchTarget(model), parsedQuery));
    const filteredGroups = [];
    for (const group of groups) {
      const baseMatch = matchesSearch(modelSearchTarget(group.baseModel), parsedQuery);
      const matchingVariants = group.variants.filter((entry) =>
        matchesSearch(modelSearchTarget(entry.model), parsedQuery)
      );
      if (baseMatch) {
        filteredGroups.push(group);
        continue;
      }
      if (matchingVariants.length > 0) {
        const pills = matchingVariants.filter((entry) =>
          entry.pillKey !== "base" && entry.model.value !== group.baseModel.value
        );
        filteredGroups.push({
          ...group,
          pills,
        });
      }
    }
    return { groups: filteredGroups, ungrouped: filteredUngrouped };
  }
  return { groups, ungrouped };
}
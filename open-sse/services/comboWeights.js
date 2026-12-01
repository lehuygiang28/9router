export const MIN_WEIGHT = 0.1;
export const MAX_WEIGHT = 100;

const round2 = (n) => Math.round(n * 100) / 100;

function readWeight(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const weight = round2(value);
  if (weight === 1 || weight === -1) return null;
  if (weight >= MIN_WEIGHT && weight <= MAX_WEIGHT) return weight;
  if (weight >= -MAX_WEIGHT && weight < -1) return weight;
  return undefined;
}

export function isValidWeight(value) {
  return readWeight(value) !== undefined;
}

export function normalizeWeight(value) {
  return readWeight(value) ?? null;
}

export function effectiveWeights(length, modelWeights) {
  const source = Array.isArray(modelWeights) ? modelWeights : [];
  return Array.from({ length }, (_, i) => {
    const weight = normalizeWeight(source[i]);
    if (weight === null) return 1;
    return weight < 0 ? 1 / Math.abs(weight) : weight;
  });
}

export function hasCustomShare(modelWeights) {
  return Array.isArray(modelWeights) && modelWeights.some((w) => normalizeWeight(w) !== null);
}

export function parseModelWeights(models, input) {
  if (input === undefined) return { ok: true, value: undefined };
  if (input === null) return { ok: true, value: null };
  const count = Array.isArray(models) ? models.length : 0;
  if (!Array.isArray(input)) return { ok: false, error: "modelWeights must be an array or null" };
  if (input.length !== count) return { ok: false, error: `modelWeights must have ${count} entries, one per model` };
  const value = [];
  for (const entry of input) {
    const weight = entry === null ? null : readWeight(entry);
    if (weight === undefined) {
      return {
        ok: false,
        error: `Each model weight must be null, a number from ${MIN_WEIGHT} to ${MAX_WEIGHT}, or a negative number from -${MAX_WEIGHT} to -1. ×-2 means half as often.`,
      };
    }
    value.push(weight);
  }
  return { ok: true, value: value.some((w) => w !== null) ? value : null };
}

export function realignWeights(oldModels, oldWeights, newModels) {
  if (!hasCustomShare(oldWeights) || !Array.isArray(oldModels) || !Array.isArray(newModels)) return null;
  const used = new Set();
  const next = newModels.map((model) => {
    const i = oldModels.findIndex((m, idx) => m === model && !used.has(idx));
    if (i === -1) return null;
    used.add(i);
    return normalizeWeight(oldWeights[i]);
  });
  return next.some((w) => w !== null) ? next : null;
}

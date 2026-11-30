export const MIN_WEIGHT = 0.1;
export const MAX_WEIGHT = 100;

const round2 = (n) => Math.round(n * 100) / 100;

export function normalizeWeight(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const weight = round2(value);
  if (weight < MIN_WEIGHT || weight > MAX_WEIGHT || weight === 1) return null;
  return weight;
}

export function effectiveWeights(length, modelWeights) {
  const source = Array.isArray(modelWeights) ? modelWeights : [];
  return Array.from({ length }, (_, i) => normalizeWeight(source[i]) ?? 1);
}

export function hasCustomShare(modelWeights) {
  return Array.isArray(modelWeights) && modelWeights.some((w) => normalizeWeight(w) !== null);
}

export function sharePercents(modelWeights) {
  const weights = effectiveWeights(Array.isArray(modelWeights) ? modelWeights.length : 0, modelWeights);
  if (weights.length === 0) return [];
  const total = weights.reduce((sum, w) => sum + w, 0);
  const exact = weights.map((w) => (w / total) * 100);
  const percents = exact.map(Math.floor);
  const remaining = 100 - percents.reduce((sum, p) => sum + p, 0);
  const byRemainder = exact
    .map((p, i) => ({ i, rest: p - Math.floor(p) }))
    .sort((a, b) => b.rest - a.rest || a.i - b.i);
  for (let k = 0; k < remaining; k++) percents[byRemainder[k].i] += 1;
  return percents;
}

export function weightForPercent(percent, otherEffectiveSum) {
  if (!(percent >= 1 && percent <= 99) || !(otherEffectiveSum > 0)) return null;
  const raw = (percent / (100 - percent)) * otherEffectiveSum;
  return normalizeWeight(Math.min(MAX_WEIGHT, Math.max(MIN_WEIGHT, round2(raw))));
}

export function parseModelWeights(models, input) {
  if (input === undefined) return { ok: true, value: undefined };
  if (input === null) return { ok: true, value: null };
  const count = Array.isArray(models) ? models.length : 0;
  if (!Array.isArray(input)) return { ok: false, error: "modelWeights must be an array or null" };
  if (input.length !== count) return { ok: false, error: `modelWeights must have ${count} entries, one per model` };
  const value = [];
  for (const entry of input) {
    if (entry === null) {
      value.push(null);
      continue;
    }
    if (typeof entry !== "number" || !Number.isFinite(entry) || entry < MIN_WEIGHT || entry > MAX_WEIGHT) {
      return { ok: false, error: `Each model weight must be null or a number from ${MIN_WEIGHT} to ${MAX_WEIGHT}` };
    }
    value.push(normalizeWeight(entry));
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

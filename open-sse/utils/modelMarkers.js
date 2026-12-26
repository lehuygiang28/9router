// Claude Code appends a bracketed context marker to the model name when the
// 1M-context beta is toggled on: `claude-opus-5` becomes `claude-opus-5[1m]`.
// Codex clients may also select trailing tier markers `[fast]` / `[ultrafast]`
// (optionally stacked with `[1m]`). These markers are client/catalog annotations,
// not upstream model ids.

const CONTEXT_MARKER = /\[1m\]$/i;
const TIER_FAST = /^fast$/i;
const TIER_ULTRAFAST = /^ultrafast$/i;
const TRAILING_TAG = /\[([^\]]+)\]$/i;
const THINKING_SUFFIX = /\([^()]+\)$/;

function splitProviderPrefix(modelStr) {
  const slash = modelStr.lastIndexOf("/");
  if (slash === -1) return { prefix: "", local: modelStr };
  return { prefix: modelStr.slice(0, slash + 1), local: modelStr.slice(slash + 1) };
}

function joinProviderPrefix(prefix, local) {
  return prefix ? `${prefix}${local}` : local;
}

function peelTierBracketMarkers(local) {
  let rest = local;
  const trailingTags = [];

  for (;;) {
    const match = rest.match(TRAILING_TAG);
    if (!match) break;
    trailingTags.push(match[1]);
    rest = rest.slice(0, -match[0].length);
  }

  if (trailingTags.length === 0) {
    return { local, serviceTier: null };
  }

  trailingTags.reverse();

  let sawFast = false;
  let sawUltra = false;
  const keptTags = [];
  for (const tag of trailingTags) {
    if (TIER_FAST.test(tag)) {
      sawFast = true;
      continue;
    }
    if (TIER_ULTRAFAST.test(tag)) {
      sawUltra = true;
      continue;
    }
    keptTags.push(tag);
  }

  let serviceTier = null;
  if (sawFast && !sawUltra) serviceTier = "priority";
  else if (sawUltra && !sawFast) serviceTier = "ultrafast";

  const rebuiltLocal = rest + keptTags.map((tag) => `[${tag}]`).join("");
  return { local: rebuiltLocal, serviceTier };
}

// Returns { model, serviceTier } — serviceTier is priority | ultrafast | null.
export function stripModelServiceTierMarker(modelStr) {
  if (typeof modelStr !== "string") return { model: modelStr, serviceTier: null };

  const trimmed = modelStr.trim();
  const { prefix, local } = splitProviderPrefix(trimmed);

  let thinkingSuffix = "";
  let segment = local;
  if (THINKING_SUFFIX.test(segment) && !/\[[^\]]+\]$/.test(segment)) {
    const thinkMatch = segment.match(/(\([^()]+\))$/);
    thinkingSuffix = thinkMatch[1];
    segment = segment.slice(0, -thinkingSuffix.length);
  }

  let { local: stripped, serviceTier } = peelTierBracketMarkers(segment);
  let resultLocal = stripped + thinkingSuffix;

  if (!serviceTier) {
    const fromFull = peelTierBracketMarkers(local);
    if (fromFull.serviceTier) {
      resultLocal = fromFull.local;
      serviceTier = fromFull.serviceTier;
    }
  }

  const model = resultLocal === local ? modelStr : joinProviderPrefix(prefix, resultLocal);
  return { model, serviceTier };
}

// Returns { model, contextMarker } — contextMarker is null when there is none.
export function stripModelContextMarker(modelStr) {
  if (typeof modelStr !== "string") return { model: modelStr, contextMarker: null };
  const trimmed = modelStr.trim();
  const match = trimmed.match(CONTEXT_MARKER);
  if (!match) return { model: modelStr, contextMarker: null };
  return { model: trimmed.slice(0, -match[0].length), contextMarker: match[0].slice(1, -1).toLowerCase() };
}
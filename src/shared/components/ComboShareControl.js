"use client";

import { useState } from "react";
import { MIN_WEIGHT, MAX_WEIGHT, isValidWeight, normalizeWeight } from "open-sse/services/comboWeights.js";

const PRESETS = [2, 3, 5, -2, -3, -5];
const PARTIAL_NUMBER = /^-?$|^-?\d*\.$/;

const inputClass = "w-full min-w-0 rounded border border-black/10 bg-white px-1.5 py-0.5 font-mono text-xs text-text-main outline-none focus:border-primary dark:border-white/10 dark:bg-black/20";

function SharePanel({ weights, index, onChange, onClose }) {
  const weight = normalizeWeight(weights[index]);
  const [multiplier, setMultiplier] = useState(weight === null ? "" : String(weight));
  const [error, setError] = useState("");

  const apply = (value) => {
    setError("");
    onChange(value);
    setMultiplier(String(value));
  };

  const handleMultiplier = (raw) => {
    setMultiplier(raw);
    const text = raw.trim();
    if (PARTIAL_NUMBER.test(text)) {
      setError("");
      return;
    }
    const value = Number(text);
    if (!isValidWeight(value)) {
      setError(`Use a multiplier from ${MIN_WEIGHT} to ${MAX_WEIGHT}, or from -${MAX_WEIGHT} to -1`);
      return;
    }
    setError("");
    onChange(normalizeWeight(value));
  };

  return (
    <div className="order-last mt-1 mb-0.5 flex basis-full flex-col gap-2 rounded-md border border-black/10 bg-white/60 p-2 dark:border-white/10 dark:bg-black/20">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-text-main">Multiplier</span>
        <button
          type="button"
          onClick={onClose}
          className="p-0.5 rounded text-text-muted hover:text-primary hover:bg-black/5 dark:hover:bg-white/5"
          title="Close"
        >
          <span className="material-symbols-outlined text-[12px]">close</span>
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {PRESETS.map((value) => (
          <button
            key={value}
            type="button"
            onClick={() => apply(value)}
            className={`rounded border px-2 py-0.5 font-mono text-[11px] transition-colors ${
              weight === value
                ? "border-primary bg-primary/10 text-primary"
                : "border-border/70 text-text-main hover:border-primary/50 hover:bg-primary/5"
            }`}
          >
            ×{value}
          </button>
        ))}
      </div>
      <label className="flex min-w-0 flex-col gap-0.5 text-[10px] text-text-muted">
        Multiplier
        <input
          type="number"
          inputMode="decimal"
          min={-MAX_WEIGHT}
          max={MAX_WEIGHT}
          step="any"
          placeholder="1"
          value={multiplier}
          onChange={(e) => handleMultiplier(e.target.value)}
          className={inputClass}
        />
      </label>
      {error && <p className="text-[11px] text-red-500">{error}</p>}
      <p className="text-[10px] text-text-muted">
        No multiplier counts as ×1. ×2 is picked twice as often. ×-2 is picked half as often. Fallback still tries the list from the top. If this model cannot read the request, a model that can is tried first.
      </p>
      <div>
        <button
          type="button"
          onClick={() => { onChange(null); onClose(); }}
          disabled={weight === null}
          className={`rounded px-1.5 py-0.5 text-[11px] transition-colors ${
            weight === null ? "text-text-muted/40 cursor-not-allowed" : "text-text-muted hover:text-red-500 hover:bg-red-500/10"
          }`}
        >
          Remove multiplier
        </button>
      </div>
    </div>
  );
}

export default function ComboShareControl({ weights, index, open, onToggle, onChange }) {
  const weight = normalizeWeight(weights[index]);
  if (weights.length < 2 && weight === null) return null;

  return (
    <>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        title="Round robin multiplier"
        className={weight === null
          ? "shrink-0 rounded px-1 py-0.5 text-[10px] text-text-muted transition-colors hover:text-primary hover:bg-black/5 dark:hover:bg-white/5"
          : "shrink-0 inline-flex items-center rounded-full border border-primary/40 bg-primary/5 px-1.5 py-0.5 font-mono text-[10px] text-primary transition-colors hover:border-primary"}
      >
        {weight === null ? "Set ×" : `×${weight}`}
      </button>
      {open && <SharePanel weights={weights} index={index} onChange={onChange} onClose={onToggle} />}
    </>
  );
}

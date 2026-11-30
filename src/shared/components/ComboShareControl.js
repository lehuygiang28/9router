"use client";

import { useState } from "react";
import {
  MIN_WEIGHT,
  MAX_WEIGHT,
  effectiveWeights,
  hasCustomShare,
  normalizeWeight,
  sharePercents,
  weightForPercent,
} from "open-sse/services/comboWeights.js";

const PRESETS = [2, 3, 5];

const withWeight = (weights, index, weight) => weights.map((w, i) => (i === index ? weight : w));

const inputClass = "w-full min-w-0 rounded border border-black/10 bg-white px-1.5 py-0.5 font-mono text-xs text-text-main outline-none focus:border-primary dark:border-white/10 dark:bg-black/20";

function SharePanel({ weights, index, onChange, onClose }) {
  const weight = normalizeWeight(weights[index]);
  const otherSum = effectiveWeights(weights.length, weights).reduce((sum, w, i) => (i === index ? sum : sum + w), 0);
  const [multiplier, setMultiplier] = useState(weight === null ? "" : String(weight));
  const [percent, setPercent] = useState(String(sharePercents(weights)[index]));
  const [error, setError] = useState("");
  const [hint, setHint] = useState("");

  const achievedPercent = (next) => sharePercents(withWeight(weights, index, next))[index];

  const handlePreset = (value) => {
    setError("");
    setHint("");
    onChange(value);
    setMultiplier(String(value));
    setPercent(String(achievedPercent(value)));
  };

  const handleMultiplier = (raw) => {
    setMultiplier(raw);
    setHint("");
    const value = Number(raw);
    if (raw.trim() !== "" && (!Number.isFinite(value) || value < MIN_WEIGHT || value > MAX_WEIGHT)) {
      setError(`Use a multiplier from ${MIN_WEIGHT} to ${MAX_WEIGHT}`);
      return;
    }
    setError("");
    if (raw.trim() === "") return;
    const next = normalizeWeight(value);
    onChange(next);
    setPercent(String(achievedPercent(next)));
  };

  const handlePercent = (raw) => {
    setPercent(raw);
    setHint("");
    const value = Number(raw);
    if (raw.trim() !== "" && (!Number.isFinite(value) || value < 1 || value > 99)) {
      setError("Use a percent from 1 to 99");
      return;
    }
    setError("");
    if (raw.trim() === "") return;
    const next = weightForPercent(value, otherSum);
    onChange(next);
    setMultiplier(next === null ? "" : String(next));
    const achieved = achievedPercent(next);
    if (Math.abs(achieved - value) >= 1) setHint(`Closest share is ${achieved}%`);
  };

  const handleRemove = () => {
    onChange(null);
    onClose();
  };

  return (
    <div className="order-last mt-1 mb-0.5 flex basis-full flex-col gap-2 rounded-md border border-black/10 bg-white/60 p-2 dark:border-white/10 dark:bg-black/20">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-text-main">Round robin share</span>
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
            onClick={() => handlePreset(value)}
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
      <div className="grid grid-cols-2 gap-2">
        <label className="flex min-w-0 flex-col gap-0.5 text-[10px] text-text-muted">
          Multiplier
          <input
            type="number"
            inputMode="decimal"
            min={MIN_WEIGHT}
            max={MAX_WEIGHT}
            step="any"
            placeholder="1"
            value={multiplier}
            onChange={(e) => handleMultiplier(e.target.value)}
            className={inputClass}
          />
        </label>
        <label className="flex min-w-0 flex-col gap-0.5 text-[10px] text-text-muted">
          Percent
          <input
            type="number"
            inputMode="decimal"
            min={1}
            max={99}
            step="any"
            value={percent}
            onChange={(e) => handlePercent(e.target.value)}
            className={inputClass}
          />
        </label>
      </div>
      {error && <p className="text-[11px] text-red-500">{error}</p>}
      {!error && hint && <p className="text-[11px] text-text-muted">{hint}</p>}
      <p className="text-[10px] text-text-muted">
        A model with no share counts as ×1. Round robin uses the ratio. Fallback still tries the list from the top. If this model cannot read the request, a model that can is tried first.
      </p>
      <div>
        <button
          type="button"
          onClick={handleRemove}
          disabled={weight === null}
          className={`rounded px-1.5 py-0.5 text-[11px] transition-colors ${
            weight === null ? "text-text-muted/40 cursor-not-allowed" : "text-text-muted hover:text-red-500 hover:bg-red-500/10"
          }`}
        >
          Remove share
        </button>
      </div>
    </div>
  );
}

export default function ComboShareControl({ weights, index, open, onToggle, onChange }) {
  const weight = normalizeWeight(weights[index]);
  if (weights.length < 2 && weight === null) return null;
  const percent = sharePercents(weights)[index];

  return (
    <>
      {weight === null && hasCustomShare(weights) && (
        <span className="shrink-0 text-[10px] text-text-muted">{percent}%</span>
      )}
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        title="Round robin share"
        className={weight === null
          ? "shrink-0 rounded px-1 py-0.5 text-[10px] text-text-muted transition-colors hover:text-primary hover:bg-black/5 dark:hover:bg-white/5"
          : "shrink-0 inline-flex items-center rounded-full border border-primary/40 bg-primary/5 px-1.5 py-0.5 font-mono text-[10px] text-primary transition-colors hover:border-primary"}
      >
        {weight === null ? "Share" : `×${weight} · ${percent}%`}
      </button>
      {open && <SharePanel weights={weights} index={index} onChange={onChange} onClose={onToggle} />}
    </>
  );
}

"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import PropTypes from "prop-types";
import { Card, Badge, Button } from "@/shared/components";
import { useNotificationStore } from "@/store/notificationStore";
import { resolveProviderId } from "@/shared/constants/providers";

function uniqueModelList(modelIds) {
  const seen = new Set();
  const out = [];
  for (const id of modelIds || []) {
    const t = String(id || "").trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

export default function SystemPromptCard({ providerId, modelIds = [] }) {
  const notify = useNotificationStore();
  const canonicalId = useMemo(() => resolveProviderId(providerId), [providerId]);
  const catalogModels = useMemo(() => uniqueModelList(modelIds), [modelIds]);

  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [providerPrompt, setProviderPrompt] = useState("");
  const [savedProviderPrompt, setSavedProviderPrompt] = useState("");
  const [modelMap, setModelMap] = useState({});
  const [savingProvider, setSavingProvider] = useState(false);

  const [pickerValue, setPickerValue] = useState("");
  const [customModelId, setCustomModelId] = useState("");
  const [activeModelId, setActiveModelId] = useState("");
  const [modelDraft, setModelDraft] = useState("");
  const [savingModel, setSavingModel] = useState(false);

  const configuredModelIds = useMemo(
    () => Object.keys(modelMap).filter((id) => typeof modelMap[id] === "string" && modelMap[id].trim()),
    [modelMap],
  );
  const hasProviderPrompt = Boolean(savedProviderPrompt.trim());
  const modelOverrideCount = configuredModelIds.length;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const res = await fetch("/api/system-prompts", { cache: "no-store" });
        if (!res.ok || cancelled) return;
        const data = await res.json();
        const p = data.providers?.[canonicalId] ?? data.providers?.[providerId] ?? "";
        const nested = data.models?.[canonicalId] ?? data.models?.[providerId] ?? {};
        const map = nested && typeof nested === "object" && !Array.isArray(nested) ? { ...nested } : {};
        if (cancelled) return;
        setProviderPrompt(p);
        setSavedProviderPrompt(p);
        setModelMap(map);
        const configured = Object.keys(map).filter((id) => map[id]?.trim());
        const nextActive = configured[0] || catalogModels[0] || "";
        setActiveModelId(nextActive);
        setModelDraft(nextActive ? (map[nextActive] || "") : "");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [canonicalId, providerId, catalogModels]);

  useEffect(() => {
    if (!activeModelId) {
      setModelDraft("");
      return;
    }
    setModelDraft(modelMap[activeModelId] || "");
  }, [activeModelId, modelMap]);

  const patchPrompt = useCallback(async (payload) => {
    const res = await fetch("/api/system-prompts", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || "Failed to save");
    }
    return res.json();
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/system-prompts", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      const p = data.providers?.[canonicalId] ?? "";
      const nested = data.models?.[canonicalId] ?? {};
      const map = nested && typeof nested === "object" && !Array.isArray(nested) ? { ...nested } : {};
      setProviderPrompt(p);
      setSavedProviderPrompt(p);
      setModelMap(map);
    } finally {
      setLoading(false);
    }
  }, [canonicalId]);

  const saveProvider = async () => {
    setSavingProvider(true);
    try {
      const data = await patchPrompt({
        scope: "provider",
        providerId: canonicalId,
        prompt: providerPrompt,
      });
      const p = data.providers?.[canonicalId] ?? "";
      setSavedProviderPrompt(p);
      setProviderPrompt(p);
      notify.success("Provider system prompt saved");
    } catch (e) {
      notify.error(e.message || "Failed to save provider prompt");
    } finally {
      setSavingProvider(false);
    }
  };

  const clearProvider = async () => {
    setSavingProvider(true);
    try {
      await patchPrompt({ scope: "provider", providerId: canonicalId, prompt: "" });
      setProviderPrompt("");
      setSavedProviderPrompt("");
      notify.success("Provider system prompt cleared");
    } catch (e) {
      notify.error(e.message || "Failed to clear provider prompt");
    } finally {
      setSavingProvider(false);
    }
  };

  const resolvedModelId = () => {
    if (pickerValue === "__custom__") return customModelId.trim();
    if (pickerValue) return pickerValue.trim();
    return activeModelId.trim();
  };

  const saveModel = async () => {
    const modelId = resolvedModelId() || activeModelId.trim();
    if (!modelId) {
      notify.error("Choose or enter a model id");
      return;
    }
    setSavingModel(true);
    try {
      const data = await patchPrompt({
        scope: "model",
        providerId: canonicalId,
        modelId,
        prompt: modelDraft,
      });
      const nested = data.models?.[canonicalId] ?? {};
      setModelMap({ ...nested });
      setActiveModelId(modelId);
      setPickerValue("");
      setCustomModelId("");
      notify.success("Model system prompt saved");
    } catch (e) {
      notify.error(e.message || "Failed to save model prompt");
    } finally {
      setSavingModel(false);
    }
  };

  const removeModel = async () => {
    const modelId = activeModelId.trim();
    if (!modelId) return;
    setSavingModel(true);
    try {
      const data = await patchPrompt({
        scope: "model",
        providerId: canonicalId,
        modelId,
        prompt: "",
      });
      const nested = data.models?.[canonicalId] ?? {};
      setModelMap({ ...nested });
      setModelDraft("");
      notify.success("Model override removed");
    } catch (e) {
      notify.error(e.message || "Failed to remove model prompt");
    } finally {
      setSavingModel(false);
    }
  };

  const addModelFromPicker = () => {
    const modelId = resolvedModelId();
    if (!modelId) {
      notify.error("Choose or enter a model id");
      return;
    }
    setActiveModelId(modelId);
    setPickerValue("");
    if (pickerValue === "__custom__") setCustomModelId("");
  };

  const unconfiguredModels = catalogModels.filter((id) => !configuredModelIds.includes(id));

  return (
    <Card padding="xs">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between text-left"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="material-symbols-outlined text-primary text-[20px]">article</span>
          <span className="text-sm font-semibold">Scoped system prompts</span>
          {hasProviderPrompt && (
            <Badge variant="success" size="sm">Provider</Badge>
          )}
          {modelOverrideCount > 0 && (
            <Badge variant="success" size="sm">{`${modelOverrideCount} model${modelOverrideCount === 1 ? "" : "s"}`}</Badge>
          )}
        </div>
        <span className="material-symbols-outlined text-text-muted">
          {expanded ? "expand_less" : "expand_more"}
        </span>
      </button>

      {expanded && (
        <div className="mt-3 flex flex-col gap-4 border-t border-border pt-3">
          <p className="text-[11px] text-text-muted">
            Injected after translation, in order:{" "}
            <Link href="/dashboard/token-saver" className="text-primary underline hover:opacity-80">
              Global
            </Link>
            {" → Combo → Provider → Model"}
          </p>

          <div className="flex flex-col gap-2">
            <p className="text-xs font-medium text-text-muted">Provider-wide prompt</p>
            <textarea
              value={providerPrompt}
              onChange={(e) => setProviderPrompt(e.target.value)}
              rows={4}
              disabled={loading || savingProvider}
              placeholder="Applies to every model on this provider unless overridden per model."
              className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs focus:border-brand-500 focus:outline-none disabled:opacity-50"
            />
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading || savingProvider || !savedProviderPrompt.trim()}
                onClick={clearProvider}
                loading={savingProvider}
              >
                Clear
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={loading || savingProvider}
                onClick={saveProvider}
                loading={savingProvider}
              >
                Save
              </Button>
            </div>
          </div>

          <div className="flex flex-col gap-2 border-t border-border pt-3">
            <p className="text-xs font-medium text-text-muted">Per-model overrides</p>
            {configuredModelIds.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {configuredModelIds.map((id) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setActiveModelId(id)}
                    className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] ${
                      activeModelId === id
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border text-text-muted hover:border-primary/40"
                    }`}
                  >
                    {id}
                  </button>
                ))}
              </div>
            )}
            <div className="flex flex-wrap items-end gap-2">
              <select
                value={pickerValue}
                onChange={(e) => setPickerValue(e.target.value)}
                className="min-w-[10rem] rounded-md border border-border bg-background px-2 py-1.5 text-xs focus:border-primary focus:outline-none"
              >
                <option value="">Select model…</option>
                {unconfiguredModels.map((id) => (
                  <option key={id} value={id}>{id}</option>
                ))}
                <option value="__custom__">Custom model id…</option>
              </select>
              {pickerValue === "__custom__" && (
                <input
                  value={customModelId}
                  onChange={(e) => setCustomModelId(e.target.value)}
                  placeholder="model-id or vendor/model"
                  spellCheck={false}
                  className="min-w-[12rem] flex-1 rounded-md border border-border bg-background px-2 py-1.5 font-mono text-xs focus:border-brand-500 focus:outline-none"
                />
              )}
              <Button type="button" variant="secondary" size="sm" onClick={addModelFromPicker}>
                Load
              </Button>
            </div>
            {activeModelId && (
              <p className="font-mono text-[10px] text-text-muted">Editing: {activeModelId}</p>
            )}
            <textarea
              value={modelDraft}
              onChange={(e) => setModelDraft(e.target.value)}
              rows={4}
              disabled={loading || savingModel || !activeModelId}
              placeholder={activeModelId ? "Model-specific system prompt" : "Select a model first"}
              className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs focus:border-brand-500 focus:outline-none disabled:opacity-50"
            />
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading || savingModel || !activeModelId || !modelMap[activeModelId]?.trim()}
                onClick={removeModel}
                loading={savingModel}
              >
                Remove
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={loading || savingModel || !activeModelId}
                onClick={saveModel}
                loading={savingModel}
              >
                Save
              </Button>
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="button"
              className="text-xs text-text-muted underline hover:text-primary"
              disabled={loading}
              onClick={() => refresh().catch(() => notify.error("Failed to refresh"))}
            >
              Refresh
            </button>
          </div>
        </div>
      )}
    </Card>
  );
}

SystemPromptCard.propTypes = {
  providerId: PropTypes.string.isRequired,
  modelIds: PropTypes.arrayOf(PropTypes.string),
};

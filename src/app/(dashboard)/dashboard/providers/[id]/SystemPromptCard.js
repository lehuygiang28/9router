"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import PropTypes from "prop-types";
import { Card, Badge, Button } from "@/shared/components";
import { useNotificationStore } from "@/store/notificationStore";
import { resolveProviderId } from "@/shared/constants/providers";

const SCOPED_ROLES = ["system", "developer", "user", "assistant"];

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

export function normalizeLoadedMessages(entry) {
  if (entry === undefined || entry === null) return [];
  if (typeof entry === "string") {
    const t = entry.trim();
    return t ? [{ role: "system", content: t }] : [];
  }
  if (!Array.isArray(entry)) return [];
  return entry.map((item) => ({
    role: SCOPED_ROLES.includes(item?.role) ? item.role : "system",
    content: typeof item.content === "string" ? item.content : "",
  }));
}

export function countScopeMessages(entry) {
  return normalizeLoadedMessages(entry).filter((m) => m.content.trim()).length;
}

export function messagesForApiPatch(messages) {
  return (messages || [])
    .map((m) => ({
      role: SCOPED_ROLES.includes(m?.role) ? m.role : "system",
      content: typeof m.content === "string" ? m.content : "",
    }))
    .filter((m) => m.content.trim());
}

export function ScopedPromptMessageList({
  messages,
  onChange,
  disabled = false,
  idPrefix = "scoped-prompt",
  minRows = 1,
}) {
  const rows = Array.isArray(messages) && messages.length ? messages : [{ role: "system", content: "" }];

  const emit = (next) => {
    if (!next.length && minRows > 0) {
      onChange([{ role: "system", content: "" }]);
      return;
    }
    onChange(next);
  };

  const updateRow = (idx, patch) => {
    emit(rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  };

  const moveRow = (idx, dir) => {
    const j = idx + dir;
    if (j < 0 || j >= rows.length) return;
    const next = [...rows];
    [next[idx], next[j]] = [next[j], next[idx]];
    emit(next);
  };

  const removeRow = (idx) => {
    const next = rows.filter((_, i) => i !== idx);
    emit(next.length ? next : [{ role: "system", content: "" }]);
  };

  const addRow = () => {
    emit([...rows, { role: "system", content: "" }]);
  };

  return (
    <div className="flex flex-col gap-2">
      {rows.map((row, idx) => (
        <div key={`${idPrefix}-${idx}`} className="flex gap-1.5 items-start">
          <select
            value={row.role || "system"}
            disabled={disabled}
            onChange={(e) => updateRow(idx, { role: e.target.value })}
            className="w-[6.5rem] shrink-0 rounded-md border border-border bg-background px-1.5 py-1.5 text-[10px] focus:border-brand-500 focus:outline-none disabled:opacity-50"
            aria-label={`Message ${idx + 1} role`}
          >
            {SCOPED_ROLES.map((role) => (
              <option key={role} value={role}>{role}</option>
            ))}
          </select>
          <textarea
            value={row.content}
            disabled={disabled}
            onChange={(e) => updateRow(idx, { content: e.target.value })}
            rows={3}
            spellCheck={false}
            placeholder="Prompt text…"
            className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-xs focus:border-brand-500 focus:outline-none disabled:opacity-50"
          />
          <div className="flex shrink-0 flex-col gap-0.5">
            <button
              type="button"
              disabled={disabled || idx === 0}
              onClick={() => moveRow(idx, -1)}
              className="rounded p-0.5 text-text-muted hover:bg-black/5 disabled:opacity-30 dark:hover:bg-white/5"
              title="Move up"
            >
              <span className="material-symbols-outlined text-[14px]">arrow_upward</span>
            </button>
            <button
              type="button"
              disabled={disabled || idx === rows.length - 1}
              onClick={() => moveRow(idx, 1)}
              className="rounded p-0.5 text-text-muted hover:bg-black/5 disabled:opacity-30 dark:hover:bg-white/5"
              title="Move down"
            >
              <span className="material-symbols-outlined text-[14px]">arrow_downward</span>
            </button>
            <button
              type="button"
              disabled={disabled || (rows.length <= minRows && rows.length === 1)}
              onClick={() => removeRow(idx)}
              className="rounded p-0.5 text-text-muted hover:text-red-500 hover:bg-red-500/10 disabled:opacity-30"
              title="Remove"
            >
              <span className="material-symbols-outlined text-[14px]">close</span>
            </button>
          </div>
        </div>
      ))}
      <Button type="button" variant="secondary" size="sm" disabled={disabled} onClick={addRow}>
        + Add message
      </Button>
    </div>
  );
}

ScopedPromptMessageList.propTypes = {
  messages: PropTypes.arrayOf(
    PropTypes.shape({
      role: PropTypes.string,
      content: PropTypes.string,
    }),
  ),
  onChange: PropTypes.func.isRequired,
  disabled: PropTypes.bool,
  idPrefix: PropTypes.string,
  minRows: PropTypes.number,
};

export default function SystemPromptCard({ providerId, modelIds = [] }) {
  const notify = useNotificationStore();
  const canonicalId = useMemo(() => resolveProviderId(providerId), [providerId]);
  const catalogModels = useMemo(() => uniqueModelList(modelIds), [modelIds]);

  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [providerMessages, setProviderMessages] = useState([{ role: "system", content: "" }]);
  const [savedProviderMessages, setSavedProviderMessages] = useState([]);
  const [modelMap, setModelMap] = useState({});
  const [savingProvider, setSavingProvider] = useState(false);

  const [pickerValue, setPickerValue] = useState("");
  const [customModelId, setCustomModelId] = useState("");
  const [activeModelId, setActiveModelId] = useState("");
  const [modelDraftMessages, setModelDraftMessages] = useState([{ role: "system", content: "" }]);
  const [savingModel, setSavingModel] = useState(false);

  const savedProviderCount = useMemo(() => countScopeMessages(savedProviderMessages), [savedProviderMessages]);
  const configuredModelIds = useMemo(
    () => Object.keys(modelMap).filter((id) => countScopeMessages(modelMap[id]) > 0),
    [modelMap],
  );
  const modelOverrideCount = configuredModelIds.length;

  const applyPromptData = useCallback((data, options = {}) => {
    const pEntry = data.providers?.[canonicalId] ?? data.providers?.[providerId];
    const nested = data.models?.[canonicalId] ?? data.models?.[providerId] ?? {};
    const map = nested && typeof nested === "object" && !Array.isArray(nested) ? { ...nested } : {};
    const provMsgs = normalizeLoadedMessages(pEntry);
    setProviderMessages(provMsgs.length ? provMsgs : [{ role: "system", content: "" }]);
    setSavedProviderMessages(pEntry);
    setModelMap(map);
    if (options.pickActiveModel !== false) {
      const configured = Object.keys(map).filter((id) => countScopeMessages(map[id]) > 0);
      const nextActive = configured[0] || catalogModels[0] || "";
      setActiveModelId(nextActive);
      const draft = normalizeLoadedMessages(nextActive ? map[nextActive] : []);
      setModelDraftMessages(draft.length ? draft : [{ role: "system", content: "" }]);
    }
  }, [canonicalId, providerId, catalogModels]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const res = await fetch("/api/system-prompts", { cache: "no-store" });
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (cancelled) return;
        applyPromptData(data);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [applyPromptData]);

  const selectModel = useCallback((modelId, map = modelMap) => {
    const id = String(modelId || "").trim();
    if (!id) {
      setActiveModelId("");
      setModelDraftMessages([{ role: "system", content: "" }]);
      return;
    }
    setActiveModelId(id);
    const draft = normalizeLoadedMessages(map[id]);
    setModelDraftMessages(draft.length ? draft : [{ role: "system", content: "" }]);
  }, [modelMap]);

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
      applyPromptData(data, { pickActiveModel: false });
      if (activeModelId) {
        const nested = data.models?.[canonicalId] ?? {};
        const draft = normalizeLoadedMessages(nested[activeModelId]);
        setModelDraftMessages(draft.length ? draft : [{ role: "system", content: "" }]);
      }
    } finally {
      setLoading(false);
    }
  }, [applyPromptData, activeModelId, canonicalId]);

  const saveProvider = async () => {
    setSavingProvider(true);
    try {
      const data = await patchPrompt({
        scope: "provider",
        providerId: canonicalId,
        messages: messagesForApiPatch(providerMessages),
      });
      const entry = data.providers?.[canonicalId];
      setSavedProviderMessages(entry);
      const provMsgs = normalizeLoadedMessages(entry);
      setProviderMessages(provMsgs.length ? provMsgs : [{ role: "system", content: "" }]);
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
      await patchPrompt({ scope: "provider", providerId: canonicalId, messages: [] });
      setProviderMessages([{ role: "system", content: "" }]);
      setSavedProviderMessages([]);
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
        messages: messagesForApiPatch(modelDraftMessages),
      });
      const nested = data.models?.[canonicalId] ?? {};
      const map = { ...nested };
      setModelMap(map);
      selectModel(modelId, map);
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
        messages: [],
      });
      const nested = data.models?.[canonicalId] ?? {};
      const map = { ...nested };
      setModelMap(map);
      const remaining = Object.keys(map).filter((id) => countScopeMessages(map[id]) > 0);
      if (remaining.length) selectModel(remaining.includes(activeModelId) ? activeModelId : remaining[0], map);
      else selectModel("", map);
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
    selectModel(modelId);
    setPickerValue("");
    if (pickerValue === "__custom__") setCustomModelId("");
  };

  const unconfiguredModels = catalogModels.filter((id) => !configuredModelIds.includes(id));
  const activeModelSaved = activeModelId && countScopeMessages(modelMap[activeModelId]) > 0;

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
          {savedProviderCount > 0 && (
            <Badge variant="success" size="sm">{`Provider (${savedProviderCount})`}</Badge>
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
            <p className="text-xs font-medium text-text-muted">Provider-wide messages</p>
            <ScopedPromptMessageList
              idPrefix="provider"
              messages={providerMessages}
              onChange={setProviderMessages}
              disabled={loading || savingProvider}
            />
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading || savingProvider || savedProviderCount === 0}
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
                    onClick={() => selectModel(id)}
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
            <ScopedPromptMessageList
              idPrefix="model"
              messages={modelDraftMessages}
              onChange={setModelDraftMessages}
              disabled={loading || savingModel || !activeModelId}
            />
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading || savingModel || !activeModelId || !activeModelSaved}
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
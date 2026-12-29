"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Badge, Card } from "@/shared/components";
import {
  pickAutoPingNoticeConnection,
  shouldShowAutoPingResetToDefault,
} from "@/shared/services/autoPingModels.js";

const AUTO_PING_PROVIDERS = new Set(["codex", "claude"]);
const DEFAULT_VALUE = "__default__";

function formatTimeAgo(iso) {
  if (!iso) return "";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "";
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function formatClock(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function pickLatestConnection(connectionsMap) {
  const list = Object.values(connectionsMap || {});
  if (!list.length) return null;
  return list.slice().sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())[0];
}

function statusPillForRollup(rollup, connectionsMap) {
  const latest = pickLatestConnection(connectionsMap);
  const ago = latest?.at ? formatTimeAgo(latest.at) : "";
  switch (rollup) {
    case "ok":
      return { variant: "success", label: ago ? `OK · ${ago}` : "OK" };
    case "fallback":
      return { variant: "warning", label: "Fell back to default" };
    case "failed":
      return { variant: "error", label: "Ping failed" };
    default:
      return { variant: "default", label: "No pings yet" };
  }
}

function connectionStatusLabel(state) {
  if (state === "ok") return "OK";
  if (state === "fallback") return "Fell back";
  if (state === "failed") return "Failed";
  return "—";
}

export default function AutoPingCard({ providerId }) {
  const selectId = useId();
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [info, setInfo] = useState(null);
  const loadedFor = useRef("");

  const applyPayload = useCallback((data) => {
    setInfo(data[providerId] || null);
    loadedFor.current = providerId;
  }, [providerId]);

  useEffect(() => {
    if (!AUTO_PING_PROVIDERS.has(providerId)) return undefined;
    let cancelled = false;
    fetch("/api/auto-ping", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("Failed to load"))))
      .then((data) => {
        if (!cancelled) applyPayload(data);
      })
      .catch(() => {
        if (!cancelled) setInfo(null);
      });
    return () => { cancelled = true; };
  }, [providerId, applyPayload]);

  const loadState = useCallback(async (id) => {
    setLoading(true);
    setSaveError("");
    try {
      const res = await fetch("/api/auto-ping", { cache: "no-store" });
      if (!res.ok) throw new Error("Failed to load auto-ping settings");
      const data = await res.json();
      applyPayload(data);
    } catch (e) {
      setInfo(null);
      setSaveError(e.message || "Failed to load");
    } finally {
      setLoading(false);
    }
  }, [applyPayload]);

  const handleToggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && loadedFor.current !== providerId && !loading) {
      loadState(providerId);
    }
  };

  const patchModel = async (model) => {
    setSaving(true);
    setSaveError("");
    try {
      const res = await fetch("/api/auto-ping", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerId, model }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to save");
      setInfo(data[providerId] || data);
      loadedFor.current = providerId;
    } catch (err) {
      setSaveError(err.message || "Failed to save");
    } finally {
      setSaving(false);
    }
  };

  const handleModelChange = (e) => {
    const value = e.target.value;
    const model = value === DEFAULT_VALUE ? "" : value;
    patchModel(model);
  };

  const handleResetToDefault = () => patchModel("");

  const rollup = info?.rollup || "idle";

  const notice = useMemo(() => {
    const row = pickAutoPingNoticeConnection(rollup, info?.connections);
    if (!row) return null;
    const requested = row.requestedModel || row.model;
    const clock = formatClock(row.at);
    const err = row.errorMessage || row.errorCode || "error";
    const statusPart = row.status ? `HTTP ${row.status}` : "error";
    if (row.state === "fallback") {
      return {
        tone: "warning",
        requested,
        usedModel: row.model,
        detail: `${statusPart} ${err}`,
        clock,
      };
    }
    if (row.state === "failed") {
      return {
        tone: "error",
        requested,
        detail: `${statusPart} ${err}`,
        clock,
      };
    }
    return null;
  }, [rollup, info?.connections]);

  const showResetToDefault = shouldShowAutoPingResetToDefault({
    rollup,
    selected: info?.selected,
    defaultModel: info?.default,
  });

  if (!AUTO_PING_PROVIDERS.has(providerId)) return null;

  const effectiveLabel = info?.effective || (loading ? "…" : "—");
  const selectValue = info?.selected ? info.selected : DEFAULT_VALUE;
  const defaultLabel = info?.default ? `Default (${info.default})` : "Default";
  const options = [
    { value: DEFAULT_VALUE, label: defaultLabel },
    ...(info?.options || []).map((o) => ({ value: o.id, label: o.name || o.id })),
  ];
  const pill = statusPillForRollup(rollup, info?.connections);
  const connectionRows = Object.entries(info?.connections || {});

  return (
    <Card padding="xs">
      <button
        type="button"
        onClick={handleToggle}
        className="flex w-full items-center justify-between gap-2 text-left"
      >
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="material-symbols-outlined text-primary text-[20px]">network_ping</span>
          <span className="text-sm font-semibold">Quota auto-ping</span>
          <span className="text-xs text-text-muted truncate">Model: {effectiveLabel}</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Badge size="sm" variant={pill.variant}>{pill.label}</Badge>
          <span className="material-symbols-outlined text-text-muted">
            {expanded ? "expand_less" : "expand_more"}
          </span>
        </div>
      </button>

      {expanded && (
        <div className="mt-3 flex flex-col gap-3 border-t border-border pt-3">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={selectId} className="text-sm font-medium text-text-main">
              Auto-ping model
            </label>
            <select
              id={selectId}
              value={selectValue}
              onChange={handleModelChange}
              disabled={loading || saving || !info}
              className="w-full py-2.5 px-3.5 pr-10 text-sm text-text-main lg-inset rounded-[14px] appearance-none focus:outline-none focus:ring-2 focus:ring-brand-500/25 focus:border-brand-500/40 disabled:opacity-50 disabled:cursor-not-allowed text-[16px] sm:text-sm"
            >
              {options.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            {(notice || showResetToDefault) && (
              <div
                className={`rounded-lg border px-3 py-2 text-xs ${
                  notice?.tone === "error"
                    ? "border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-900 dark:text-amber-200"
                }`}
                role="status"
              >
                {notice && (
                  <p className="leading-relaxed">
                    {notice.tone === "warning" ? (
                      <>
                        <code className="text-[11px]">{notice.requested}</code>
                        {" failed ("}
                        {notice.detail}
                        {notice.clock ? ` at ${notice.clock}` : ""}
                        {" — pinged with default "}
                        <code className="text-[11px]">{notice.usedModel}</code>
                        {" instead. Choose another model or reset to default."}
                      </>
                    ) : (
                      <>
                        {"Auto-ping failed for "}
                        <code className="text-[11px]">{notice.requested}</code>
                        {" ("}
                        {notice.detail}
                        {notice.clock ? ` at ${notice.clock}` : ""}
                        {"). Check credentials or pick another model."}
                      </>
                    )}
                  </p>
                )}
                {showResetToDefault && (
                  <button
                    type="button"
                    onClick={handleResetToDefault}
                    disabled={saving || !info}
                    className={`font-medium underline underline-offset-2 hover:no-underline disabled:opacity-50 ${notice ? "mt-2" : ""}`}
                  >
                    Reset to default
                  </button>
                )}
              </div>
            )}
            {saveError ? (
              <p className="text-xs text-red-500 flex items-center gap-1" role="alert">
                <span aria-hidden="true" className="material-symbols-outlined text-[14px]">error</span>
                {saveError}
              </p>
            ) : (
              <p className="text-xs text-text-muted">
                Applies to all connections on this provider. Each ping uses a little quota.
              </p>
            )}
          </div>

          {connectionRows.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <p className="text-xs font-medium text-text-main">Connections (auto-ping enabled)</p>
              <ul className="flex flex-col gap-1 text-xs text-text-muted">
                {connectionRows.map(([id, row]) => (
                  <li
                    key={id}
                    className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 rounded-md bg-black/[0.03] px-2 py-1.5 dark:bg-white/[0.04]"
                  >
                    <span className="font-medium text-text-main truncate max-w-[50%]">{row.name || id}</span>
                    <span className="truncate">{row.model || "—"}</span>
                    <span>{formatTimeAgo(row.at) || "—"}</span>
                    <Badge size="sm" variant={row.state === "ok" ? "success" : row.state === "fallback" ? "warning" : row.state === "failed" ? "error" : "default"}>
                      {connectionStatusLabel(row.state)}
                    </Badge>
                    {row.state === "failed" && row.errorMessage ? (
                      <span className="w-full truncate text-[11px] text-red-600 dark:text-red-400">{row.errorMessage}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

AutoPingCard.propTypes = {
  providerId: PropTypes.string.isRequired,
};
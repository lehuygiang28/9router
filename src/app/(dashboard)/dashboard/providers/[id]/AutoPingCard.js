"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Card, Select } from "@/shared/components";

const AUTO_PING_PROVIDERS = new Set(["codex", "claude"]);
const DEFAULT_VALUE = "__default__";

export default function AutoPingCard({ providerId }) {
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [info, setInfo] = useState(null);
  const loadedFor = useRef("");

  useEffect(() => {
    if (!AUTO_PING_PROVIDERS.has(providerId)) return undefined;
    let cancelled = false;
    fetch("/api/auto-ping", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("Failed to load"))))
      .then((data) => {
        if (cancelled) return;
        setInfo(data[providerId] || null);
        loadedFor.current = providerId;
      })
      .catch(() => {
        if (!cancelled) setInfo(null);
      });
    return () => { cancelled = true; };
  }, [providerId]);

  const loadState = useCallback(async (id) => {
    setLoading(true);
    setSaveError("");
    try {
      const res = await fetch("/api/auto-ping", { cache: "no-store" });
      if (!res.ok) throw new Error("Failed to load auto-ping settings");
      const data = await res.json();
      setInfo(data[id] || null);
      loadedFor.current = id;
    } catch (e) {
      setInfo(null);
      setSaveError(e.message || "Failed to load");
    } finally {
      setLoading(false);
    }
  }, []);

  const handleToggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && loadedFor.current !== providerId && !loading) {
      loadState(providerId);
    }
  };

  const handleModelChange = async (e) => {
    const value = e.target.value;
    const model = value === DEFAULT_VALUE ? "" : value;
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

  if (!AUTO_PING_PROVIDERS.has(providerId)) return null;

  const effectiveLabel = info?.effective || (loading ? "…" : "—");
  const selectValue = info?.selected ? info.selected : DEFAULT_VALUE;
  const defaultLabel = info?.default ? `Default (${info.default})` : "Default";
  const options = [
    { value: DEFAULT_VALUE, label: defaultLabel },
    ...(info?.options || []).map((o) => ({ value: o.id, label: o.name || o.id })),
  ];

  return (
    <Card padding="xs">
      <button
        type="button"
        onClick={handleToggle}
        className="flex w-full items-center justify-between text-left"
      >
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="material-symbols-outlined text-primary text-[20px]">network_ping</span>
          <span className="text-sm font-semibold">Quota auto-ping</span>
          <span className="text-xs text-text-muted truncate">Model: {effectiveLabel}</span>
        </div>
        <span className="material-symbols-outlined text-text-muted shrink-0">
          {expanded ? "expand_less" : "expand_more"}
        </span>
      </button>

      {expanded && (
        <div className="mt-3 flex flex-col gap-3 border-t border-border pt-3">
          <Select
            label="Auto-ping model"
            hint="Applies to all connections on this provider. Each ping uses a little quota."
            value={selectValue}
            onChange={handleModelChange}
            options={options}
            disabled={loading || saving || !info}
            placeholder="Select model"
            error={saveError || undefined}
          />
        </div>
      )}
    </Card>
  );
}

AutoPingCard.propTypes = {
  providerId: PropTypes.string.isRequired,
};
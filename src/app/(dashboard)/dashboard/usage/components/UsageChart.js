"use client";

import { useState, useEffect } from "react";
import PropTypes from "prop-types";
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from "recharts";
import Card from "@/shared/components/Card";
import { Skeleton, UsageChartSkeleton, SectionBusyOverlay } from "@/shared/components/Loading";
import { cn } from "@/shared/utils/cn";
import { usageChartApiUrl } from "../utils/usagePeriodQuery";
import { fmtCompactTokens } from "./tokenDisplay";

const fmtCost = (n) => `$${(n || 0).toFixed(4)}`;
const fmtRequests = (n) => String(n || 0);

const VIEW_MODES = [
  { value: "tokens", label: "Tokens" },
  { value: "requests", label: "Requests" },
  { value: "cost", label: "Cost" },
];

const VIEW_CONFIG = {
  tokens:   { dataKey: "tokens",   color: "#6366f1", gradId: "gradTokens",   formatter: fmtCompactTokens, label: "Tokens" },
  requests: { dataKey: "requests", color: "#14b8a6", gradId: "gradRequests", formatter: fmtRequests, label: "Requests" },
  cost:     { dataKey: "cost",     color: "#f59e0b", gradId: "gradCost",     formatter: fmtCost,     label: "Cost" },
};

export default function UsageChart({ period = "7d", customRange = null, statsRefreshing = false }) {
  const [data, setData] = useState([]);
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState("tokens");

  const MIN_CHART_BUSY_MS = 750;

  const customReady = period !== "custom" || (customRange?.startDate && customRange?.endDate);

  useEffect(() => {
    if (!customReady) {
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    let busyTimer = null;
    const startedAt = Date.now();
    setLoading(true);

    (async () => {
      try {
        const res = await fetch(usageChartApiUrl(period, customRange), { signal: controller.signal });
        if (res.ok) {
          const json = await res.json();
          if (!controller.signal.aborted) setData(json);
        }
      } catch (e) {
        if (e?.name !== "AbortError") {
          console.error("Failed to fetch chart data:", e);
        }
      } finally {
        if (controller.signal.aborted) return;
        const wait = Math.max(0, MIN_CHART_BUSY_MS - (Date.now() - startedAt));
        busyTimer = window.setTimeout(() => {
          if (!controller.signal.aborted) setLoading(false);
        }, wait);
      }
    })();

    return () => {
      controller.abort();
      if (busyTimer != null) window.clearTimeout(busyTimer);
    };
  }, [period, customRange?.startDate, customRange?.endDate, customReady]);

  const cfg = VIEW_CONFIG[viewMode];
  const hasData = data.some((d) => (d[cfg.dataKey] || 0) > 0);
  const chartBusy = loading || statsRefreshing;

  if (loading && !data.length) {
    return <UsageChartSkeleton />;
  }

  return (
    <Card className={cn("relative flex min-w-0 flex-col gap-3 p-3 sm:p-4", chartBusy && data.length && "opacity-80")}>
      <div
        className="grid w-full items-center gap-1 rounded-full lg-inset p-1 sm:w-auto sm:self-start"
        style={{ gridTemplateColumns: `repeat(${VIEW_MODES.length}, minmax(0, 1fr))` }}
      >
        {VIEW_MODES.map((m) => (
          <button
            key={m.value}
            type="button"
            aria-pressed={viewMode === m.value}
            onClick={() => setViewMode(m.value)}
            className={`px-3 py-1 rounded-full text-sm font-medium transition-colors ${viewMode === m.value ? "bg-[#e56a4a] text-white shadow-sm" : "text-text-muted hover:text-text-main hover:bg-surface-2"}`}
          >
            {m.label}
          </button>
        ))}
      </div>

      {loading ? (
        <div className="flex h-[220px] flex-col justify-end gap-2 px-1 pb-1">
          <Skeleton className="h-[200px] w-full rounded-lg" />
        </div>
      ) : !hasData ? (
        <div className="h-48 flex items-center justify-center text-text-muted text-sm">No data for this period</div>
      ) : (
        <ResponsiveContainer width="100%" height={220}>
          <AreaChart data={data} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
            <defs>
              <linearGradient id="gradTokens" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="#6366f1" stopOpacity={0.25} />
                <stop offset="95%" stopColor="#6366f1" stopOpacity={0} />
              </linearGradient>
              <linearGradient id="gradRequests" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="#14b8a6" stopOpacity={0.25} />
                <stop offset="95%" stopColor="#14b8a6" stopOpacity={0} />
              </linearGradient>
              <linearGradient id="gradCost" x1="0" y1="0" x2="0" y2="1">
                <stop offset="5%" stopColor="#f59e0b" stopOpacity={0.25} />
                <stop offset="95%" stopColor="#f59e0b" stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid stroke="var(--color-border)" strokeDasharray="3 3" strokeOpacity={0.6} />
            <XAxis
              dataKey="label"
              tick={{ fontSize: 10, fill: "currentColor", fillOpacity: 0.5 }}
              tickLine={false}
              axisLine={false}
              interval="preserveStartEnd"
            />
            <YAxis
              tick={{ fontSize: 10, fill: "currentColor", fillOpacity: 0.5 }}
              tickLine={false}
              axisLine={false}
              tickFormatter={cfg.formatter}
              width={50}
            />
            <Tooltip
              contentStyle={{
                backgroundColor: "var(--color-surface)",
                border: "1px solid var(--color-border)",
                borderRadius: "12px",
                boxShadow: "var(--lg-shadow)",
                fontSize: "12px",
                color: "var(--color-text-main)",
              }}
              formatter={(value) => [cfg.formatter(value), cfg.label]}
            />
            <Area
              type="monotone"
              dataKey={cfg.dataKey}
              stroke={cfg.color}
              strokeWidth={2}
              fill={`url(#${cfg.gradId})`}
              dot={false}
              activeDot={{ r: 4 }}
              isAnimationActive={false}
            />
          </AreaChart>
        </ResponsiveContainer>
      )}
      {chartBusy && data.length > 0 && (
        <SectionBusyOverlay label="Loading chart data" />
      )}
    </Card>
  );
}

UsageChart.propTypes = {
  period: PropTypes.string,
  customRange: PropTypes.shape({
    startDate: PropTypes.string,
    endDate: PropTypes.string,
  }),
  statsRefreshing: PropTypes.bool,
};

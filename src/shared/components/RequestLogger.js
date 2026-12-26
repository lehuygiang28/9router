"use client";

import { useState, useEffect } from "react";
import Card from "./Card";
import Toggle from "./Toggle";
import Badge from "./Badge";

/** Parse pipe-separated request log line (7 core fields; optional trailing tier). */
export function parseRequestLogLine(log) {
  const parts = String(log || "").split(" | ");
  if (parts.length < 7) return null;
  const tierPart = parts.length >= 8 ? parts[7] : "";
  const tierMatch = typeof tierPart === "string" && tierPart.startsWith("tier=") ? tierPart.slice(5) : "";
  const tierLabel = tierMatch === "fast" || tierMatch === "ultrafast" ? tierMatch : null;
  return {
    dateTime: parts[0],
    model: parts[1],
    provider: parts[2],
    account: parts[3],
    inputTokens: parts[4],
    outputTokens: parts[5],
    status: parts[6],
    tierLabel,
  };
}

function RequestLogTierBadge({ tierLabel }) {
  if (!tierLabel) return null;
  return (
    <Badge variant="warning" size="sm" className="ml-1 uppercase">
      {tierLabel}
    </Badge>
  );
}

export default function RequestLogger() {
  const [logs, setLogs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [autoRefresh, setAutoRefresh] = useState(true);

  useEffect(() => {
    fetchLogs();
  }, []);

  useEffect(() => {
    let interval;
    if (autoRefresh) {
      interval = setInterval(() => {
        fetchLogs(false);
      }, 3000);
    }
    return () => clearInterval(interval);
  }, [autoRefresh]);

  const fetchLogs = async (showLoading = true) => {
    if (showLoading) setLoading(true);
    try {
      const res = await fetch("/api/usage/request-logs");
      if (res.ok) {
        const data = await res.json();
        setLogs(data);
      }
    } catch (error) {
      console.error("Failed to fetch logs:", error);
    } finally {
      if (showLoading) setLoading(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h2 className="text-xl font-semibold">Request Logs</h2>
        <div className="flex items-center gap-2">
          <Toggle
            size="sm"
            checked={autoRefresh}
            onChange={setAutoRefresh}
            label="Auto Refresh (3s)"
          />
        </div>
      </div>

      <Card className="overflow-hidden bg-surface-2">
        <div className="p-0 overflow-x-auto max-h-[600px] overflow-y-auto font-mono text-xs">
          {loading && logs.length === 0 ? (
            <div className="p-8 text-center text-text-muted">Loading logs...</div>
          ) : logs.length === 0 ? (
            <div className="p-8 text-center text-text-muted">No logs recorded yet.</div>
          ) : (
            <table className="w-full text-left border-collapse whitespace-nowrap">
              <thead className="sticky top-0 bg-surface-2 border-b border-border z-10">
                <tr>
                  <th className="px-3 py-2 border-r border-border">DateTime</th>
                  <th className="px-3 py-2 border-r border-border">Model</th>
                  <th className="px-3 py-2 border-r border-border">Provider</th>
                  <th className="px-3 py-2 border-r border-border">Account</th>
                  <th className="px-3 py-2 border-r border-border">In</th>
                  <th className="px-3 py-2 border-r border-border">Out</th>
                  <th className="px-3 py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {logs.map((log, i) => {
                  const row = parseRequestLogLine(log);
                  if (!row) return null;

                  const { status, tierLabel } = row;
                  const isPending = status.includes("PENDING");
                  const isFailed = status.includes("FAILED");
                  const isSuccess = status.includes("OK");

                  return (
                    <tr key={i} className={`hover:bg-primary/5 transition-colors ${isPending ? 'bg-primary/5' : ''}`}>
                      <td className="px-3 py-1.5 border-r border-border text-text-muted">{row.dateTime}</td>
                      <td className="px-3 py-1.5 border-r border-border font-medium">
                        <span className="inline-flex items-center">
                          {row.model}
                          <RequestLogTierBadge tierLabel={tierLabel} />
                        </span>
                      </td>
                      <td className="px-3 py-1.5 border-r border-border">
                        <span className="px-1.5 py-0.5 rounded bg-surface-2 border border-border text-[10px] uppercase font-bold">
                          {row.provider}
                        </span>
                      </td>
                      <td className="px-3 py-1.5 border-r border-border truncate max-w-[150px]" title={row.account}>{row.account}</td>
                      <td className="px-3 py-1.5 border-r border-border text-right text-primary">{row.inputTokens}</td>
                      <td className="px-3 py-1.5 border-r border-border text-right text-success">{row.outputTokens}</td>
                      <td className={`px-3 py-1.5 font-bold ${isSuccess ? 'text-success' :
                          isFailed ? 'text-error' :
                            'text-primary animate-pulse'
                        }`}>
                        {status}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </Card>
      <div className="text-[10px] text-text-muted italic">
        Logs are loaded from the request history database.
      </div>
    </div>
  );
}

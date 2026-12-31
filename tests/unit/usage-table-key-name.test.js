import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const require = createRequire(import.meta.url);
const babel = require(path.join(repoRoot, "node_modules/next/dist/compiled/babel/bundle.js"));

function loadUsageTableModule() {
  const filePath = path.join(repoRoot, "src/app/(dashboard)/dashboard/usage/components/UsageTable.js");
  const source = fs.readFileSync(filePath, "utf8");
  const { code } = babel.core().transformSync(source, {
    filename: filePath,
    presets: [
      [babel.presetEnv(), { modules: "commonjs", targets: { node: "current" } }],
      [babel.presetReact(), { runtime: "automatic" }],
    ],
  });
  const mod = { exports: {} };
  const fakeRequire = (id) => {
    if (id === "@/shared/components/Card") {
      return { __esModule: true, default: ({ children, className }) => React.createElement("div", { className }, children) };
    }
    if (id === "@/shared/components/Badge") {
      return { __esModule: true, default: ({ children }) => React.createElement("span", null, children) };
    }
    if (id === "@/lib/time.js") {
      return { formatLocalDate: (iso) => String(iso || ""), parseTimestamp: (iso) => new Date(iso) };
    }
    if (id === "@/shared/utils/usageGrouping") {
      return require(path.join(repoRoot, "src/shared/utils/usageGrouping.js"));
    }
    return require(id);
  };
  const fn = new Function("require", "module", "exports", code);
  fn(fakeRequire, mod, mod.exports);
  return mod.exports;
}

function readUsageStatsSource() {
  return fs.readFileSync(path.join(repoRoot, "src/shared/components/UsageStats.js"), "utf8");
}

const UsageTableMod = loadUsageTableModule();
const UsageTable = UsageTableMod.default;
const { computeColWidths } = UsageTableMod;

const API_KEY_COLUMNS = [
  { field: "keyName", label: "API Key Name", weight: 1.6 },
  { field: "rawModel", label: "Model", weight: 1 },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last", align: "right" },
];

const COMBO_COLUMNS = [
  { field: "comboName", label: "Combo", weight: 1.4 },
  { field: "rawModel", label: "Model", weight: 1 },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last", align: "right" },
];

describe("UsageTable column widths and collapsed label wrapping", () => {
  it("gives keyName a wider flexible share than rawModel and sums first 3 cols to 41%", () => {
    const widths = computeColWidths(API_KEY_COLUMNS, 4);
    expect(widths).toHaveLength(9);
    expect(widths[0]).toBeGreaterThan(14.5);
    expect(widths[0]).toBeGreaterThan(widths[1]);
    expect(widths[0] + widths[1] + widths[2]).toBeCloseTo(41, 5);
    expect(widths.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 5);
  });

  it("gives comboName a wider flexible share than rawModel and sums first 3 cols to 41%", () => {
    const widths = computeColWidths(COMBO_COLUMNS, 4);
    expect(widths).toHaveLength(9);
    expect(widths[0]).toBeGreaterThan(widths[1]);
    expect(widths[0] + widths[1] + widths[2]).toBeCloseTo(41, 5);
  });

  it("keeps equal flexible split when columns have no explicit weight", () => {
    const cols = [
      { field: "endpoint", label: "Endpoint" },
      { field: "rawModel", label: "Model" },
      { field: "provider", label: "Provider" },
      { field: "requests", label: "Requests", align: "right" },
      { field: "lastUsed", label: "Last", align: "right" },
    ];
    const widths = computeColWidths(cols, 4);
    expect(widths[0]).toBeCloseTo(14.5, 5);
    expect(widths[1]).toBeCloseTo(14.5, 5);
  });

  it("renders summaryLabelColSpan=3 with wrapping label and title tooltip", () => {
    const longKey = "production-automation-service-key-very-long-name (sk-prod***9999)";
    const groupedData = [
      {
        groupKey: longKey,
        summary: {
          requests: 12,
          promptTokens: 1000,
          cachedTokens: 0,
          completionTokens: 500,
          totalTokens: 1500,
          cost: 0.25,
          inputCost: 0.15,
          cachedCost: 0,
          outputCost: 0.1,
          totalCost: 0.25,
          lastUsed: "2026-12-24T00:00:00.000Z",
          pending: 0,
        },
        items: [],
      },
    ];

    const html = renderToStaticMarkup(
      React.createElement(UsageTable, {
        title: "",
        columns: API_KEY_COLUMNS,
        groupedData,
        tableType: "apiKey",
        sortBy: "keyName",
        sortOrder: "asc",
        onToggleSort: () => {},
        viewMode: "costs",
        storageKey: "test-apikey-table",
        summaryLabelColSpan: 3,
        renderSummaryCells: (group) =>
          React.createElement(
            React.Fragment,
            null,
            React.createElement("td", { className: "px-3 py-2.5 text-right" }, group.summary.requests),
            React.createElement("td", { className: "px-3 py-2.5 text-right" }, "Just now"),
          ),
        renderDetailCells: () => null,
        emptyMessage: "Empty",
      }),
    );

    expect(html).toContain('colSpan="3"');
    expect(html).toContain("whitespace-normal");
    expect(html).toContain("break-words");
    expect(html).toContain(`title="${longKey}"`);
    const labelSpanMatch = html.match(/<span[^>]*title="[^"]*"[^>]*>/);
    expect(labelSpanMatch).toBeTruthy();
    expect(labelSpanMatch[0]).toContain("whitespace-normal");
    expect(labelSpanMatch[0]).not.toMatch(/\btruncate\b/);
  });

  it("omits colSpan when summaryLabelColSpan defaults to 1", () => {
    const html = renderToStaticMarkup(
      React.createElement(UsageTable, {
        title: "",
        columns: [
          { field: "rawModel", label: "Model" },
          { field: "provider", label: "Provider" },
          { field: "requests", label: "Requests", align: "right" },
          { field: "lastUsed", label: "Last", align: "right" },
        ],
        groupedData: [
          {
            groupKey: "gpt-4o",
            summary: { requests: 1, promptTokens: 1, completionTokens: 1, totalTokens: 2, cost: 0.01, lastUsed: null, pending: 0 },
            items: [],
          },
        ],
        tableType: "model",
        sortBy: "rawModel",
        sortOrder: "asc",
        onToggleSort: () => {},
        viewMode: "tokens",
        storageKey: "test-model-table",
        renderSummaryCells: () =>
          React.createElement(
            React.Fragment,
            null,
            React.createElement("td", null, "—"),
            React.createElement("td", null, "1"),
            React.createElement("td", null, "Never"),
          ),
        renderDetailCells: () => null,
        emptyMessage: "Empty",
      }),
    );

    expect(html).not.toContain("colSpan=");
    expect(html).toContain("whitespace-normal");
  });

  it("wires Usage by Combo and summaryLabelColSpan in UsageStats", () => {
    const src = readUsageStatsSource();
    expect(src).toContain('{ value: "combo", label: "Usage by Combo" }');
    expect(src).toContain('case "combo":');
    expect(src).toContain('summaryLabelColSpan={activeTableConfig.summaryLabelColSpan}');
    expect(src).toContain('summaryLabelColSpan: 3');
    expect(src).toContain('Direct / No Combo');
  });
});

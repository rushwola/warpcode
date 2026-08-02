/**
 * Collapsible card showing a tool invocation and its result.
 */

import { h } from "preact";
import { useState } from "preact/hooks";
import type { ToolInvocation } from "./types.js";

export function ToolCard({ tool }: { tool: ToolInvocation }) {
  const [open, setOpen] = useState(false);
  const statusColor =
    tool.status === "failed" ? "var(--error)" :
    tool.status === "succeeded" ? "var(--vscode-charts-green)" :
    "var(--vscode-charts-blue)";
  const duration = tool.durationMs ? ` (${tool.durationMs}ms)` : "";

  return h("div", { class: `tool-card${tool.isError ? " failed" : ""}` }, [
    h("div", {
        key: "head",
        onClick: () => setOpen(!open),
        style: "cursor:pointer;display:flex;justify-content:space-between;align-items:center;user-select:none",
      }, [
        h("span", { key: "name", class: "tool-name", style: `color:${statusColor}` },
          `${tool.status === "running" ? "● " : "✓ "}${tool.name}${duration}`),
        h("span", { key: "toggle", style: "opacity:0.6;font-size:11px" }, open ? "▾" : "▸"),
      ]),
    open
      ? h("div", { key: "body", style: "margin-top:6px" }, [
          h("div", { key: "in", style: "font-size:11px;opacity:0.8;margin-bottom:4px" }, "Input:"),
          h("pre", { key: "pre-in" }, safeJson(tool.input)),
          tool.output
            ? h(Fragment2, { key: "out-wrap" }, [
                h("div", { key: "l", style: "font-size:11px;opacity:0.8;margin:4px 0" }, "Output:"),
                h("pre", { key: "pre-out" }, truncate(tool.output, 4000)),
              ])
            : null,
        ])
      : null,
  ]);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n... [truncated, ${s.length - max} more chars]`;
}

// preact has Fragment but avoid import cycle
function Fragment2(props: { children?: preact.ComponentChildren }) {
  return h("div", null, props.children);
}

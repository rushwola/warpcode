/**
 * Collapsible card showing a tool invocation and its result.
 *
 * For file-reading/editing tools, shows an "Open" button that asks the
 * extension host to open the file in VSCode.
 */

import { h, Fragment } from "preact";
import { useState } from "preact/hooks";
import type { ToolItem } from "./types.js";
import { DiagnosticsBlock, useDiagnostics } from "./DiagnosticsPanel.js";

import { vscode as getApi } from "../lib/vscode.js";
const api = getApi();

const FILE_TOOLS = new Set([
  "read_file",
  "write_file",
  "edit_file",
  "list_files",
  "glob",
  "grep",
]);

/** 编辑/写入工具：结果里可能寄生 <diagnostics> 块，需要在 diff 摘要之后单独渲染。 */
const DIAGNOSTIC_TOOLS = new Set(["edit_file", "write_file"]);

/** 从 lsp 工具的 input 拼出卡片副标题：`references src/x.ts:12:4`。 */
function lspSubtitle(tool: ToolItem): string | null {
  if (tool.name !== "lsp") return null;
  const input = (tool.input ?? {}) as Record<string, unknown>;
  const op = typeof input.operation === "string" ? input.operation : null;
  if (!op) return null;
  const file = typeof input.filePath === "string" ? input.filePath : null;
  if (op === "workspaceSymbol") {
    const q = typeof input.query === "string" ? input.query : "";
    return `workspaceSymbol "${q}"`;
  }
  if (op === "documentSymbol" && file) return `documentSymbol ${file}`;
  if (file && typeof input.line === "number" && typeof input.character === "number") {
    return `${op} ${file}:${input.line}:${input.character}`;
  }
  return file ? `${op} ${file}` : op;
}

function getFilePath(tool: ToolItem): string | null {
  if (!tool.input || typeof tool.input !== "object") return null;
  const input = tool.input as Record<string, unknown>;
  if (typeof input.path === "string") return input.path;
  if (typeof input.filePath === "string") return input.filePath;
  if (typeof input.pattern === "string" && typeof input.cwd === "string") {
    return input.cwd as string;
  }
  return null;
}

export function ToolCard({ tool }: { tool: ToolItem }) {
  const [open, setOpen] = useState(false);
  const statusColor =
    tool.status === "failed" ? "var(--error)" :
    tool.status === "succeeded" ? "var(--vscode-charts-green)" :
    "var(--vscode-charts-blue)";
  const duration = tool.durationMs ? ` (${tool.durationMs}ms)` : "";
  const filePath = getFilePath(tool);
  const isFileTool = FILE_TOOLS.has(tool.name);
  const isBash = tool.name === "bash";
  const subtitle = lspSubtitle(tool);
  // 始终调用（遵守 hooks 规则）；仅编辑/写入工具会解析到 <diagnostics> 块。
  const diag = useDiagnostics(tool.output);
  const hasDiagnostics = DIAGNOSTIC_TOOLS.has(tool.name) && diag.blocks.length > 0;

  const showTerminal = (e: Event) => {
    e.stopPropagation();
    api.postMessage({ type: "show_terminal" });
  };

  const openFile = (e: Event) => {
    e.stopPropagation();
    if (filePath) {
      api.postMessage({ type: "open_file", path: filePath });
    }
  };

  return h(
    "div",
    {
      class: `tool-card${tool.isError ? " failed" : ""}${tool.mcp?.destructive ? " mcp-destructive" : ""}`,
    },
    [
    h("div", {
      key: "head",
      onClick: () => setOpen(!open),
      style: "cursor:pointer;display:flex;justify-content:space-between;align-items:center;user-select:none;gap:8px;",
    }, [
      h("span", { key: "name", class: "tool-name", style: `color:${statusColor};flex:1;display:flex;align-items:center;gap:6px;flex-wrap:wrap;` }, [
        h("span", null, `${tool.status === "running" ? "● " : "✓ "}${tool.name}${duration}`),
        // v1.1 LSP：lsp 工具名后追加 operation + 位置副标题（折叠态也能看到查了什么）。
        subtitle
          ? h("span", {
              key: "subtitle",
              class: "tool-subtitle",
              title: subtitle,
            }, subtitle)
          : null,
        // v1.0 MCP：MCP 工具在工具名旁打 server badge；destructive 工具由卡片红框强调。
        tool.mcp
          ? h("span", {
              key: "badge",
              class: `badge mcp-tool-badge${tool.mcp.destructive ? " destructive" : ""}`,
              title: `MCP server: ${tool.mcp.server}${tool.mcp.destructive ? " · destructive" : ""}`,
            }, tool.mcp.normalizedName)
          : null,
      ]),
      isFileTool && filePath
        ? h("button", {
            key: "open",
            class: "secondary",
            onClick: openFile,
            style: "font-size:10px;padding:2px 6px;",
            title: filePath,
          }, "Open")
        : null,
      isBash
        ? h("button", {
            key: "term",
            class: "secondary",
            onClick: showTerminal,
            style: "font-size:10px;padding:2px 6px;",
          }, "Terminal")
        : null,
      h("span", { key: "toggle", style: "opacity:0.6;font-size:11px" }, open ? "▾" : "▸"),
    ]),
    open
      ? h("div", { key: "body", style: "margin-top:6px" }, [
          h("div", { key: "in-l", style: "font-size:11px;opacity:0.8;margin-bottom:4px" }, "Input:"),
          h("pre", { key: "pre-in" }, safeJson(tool.input)),
          // 编辑/写入且有诊断块：先渲染剥离了 <diagnostics> 的输出（diff 摘要等），
          // 再把诊断块渲染成可点击面板。lsp 工具等无块的走常规 pre 输出。
          hasDiagnostics
            ? h(Fragment, { key: "diag-out" }, [
                diag!.text
                  ? h(Fragment, { key: "ow" }, [
                      h("div", { key: "l", style: "font-size:11px;opacity:0.8;margin:4px 0" }, "Output:"),
                      h("pre", { key: "pre-out" }, truncate(diag!.text, 4000)),
                    ])
                  : null,
                ...diag!.blocks.map((b, i) =>
                  h(DiagnosticsBlock, { key: `diag-${i}`, block: b }),
                ),
              ])
            : tool.output
              ? h(Fragment, { key: "out-wrap" }, [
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

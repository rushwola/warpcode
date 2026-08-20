/**
 * lsp_diagnostics：主动查询诊断（v1.2 第 4 层）。
 *
 * v1.1 的诊断是"被动"的——只有编辑文件后才把该文件的诊断附在编辑结果里。本工具补两个
 * 主动场景：
 *   - scope:"file"     强制对单个文件做一次同步 + race-to-unblock 等待诊断（即使没编辑过它）；
 *   - scope:"workspace" 聚合所有已连接 server 已经分析过的文件的诊断快照（只读缓存，不触发新分析）。
 *
 * workspace 路径如实说明"只覆盖 server 已经分析过的文件"——它不是全项目 lint，未被 server
 * 打开/分析过的文件不会出现。想要某个具体文件的诊断请用 scope:"file"。
 *
 * 只读、可并发；与 lsp 工具一样经 LspController 惰性取 manager，总开关关闭时不可用。
 */
import type { Diagnostic } from "vscode-languageserver-types";

import type { LspController } from "../lsp/controller.js";
import { WarpcodeError } from "../utils/errors.js";
import type { JsonSchema, ToolDefinition, ToolResult } from "./types.js";

/** LSP DiagnosticSeverity 数值（1=Error … 4=Hint）。 */
const SEVERITY_ERROR = 1;
const SEVERITY_WARNING = 2;
const SEVERITY_INFORMATION = 3;
const SEVERITY_HINT = 4;

const SEVERITY_ORDER: Record<string, number> = {
  error: SEVERITY_ERROR,
  warning: SEVERITY_WARNING,
  information: SEVERITY_INFORMATION,
  hint: SEVERITY_HINT,
};

const WORKSPACE_LIMIT = 50;
const FILE_LIMIT = 50;

export type LspDiagnosticsInput = {
  /** 查询范围：workspace 聚合已分析文件的缓存诊断；file 主动同步并等待单文件诊断。 */
  scope: "workspace" | "file";
  /** scope=file 时必填，workspace 相对路径。 */
  filePath?: string;
  /**
   * 最低严重等级（包含）：error（默认，只看错误）/ warning / information / hint。
   * 取该等级及更高严重度的诊断（severity 数值越小越严重）。
   */
  severity?: "error" | "warning" | "information" | "hint";
};

export const lspDiagnosticsInputSchema: JsonSchema = {
  type: "object",
  properties: {
    scope: {
      type: "string",
      enum: ["workspace", "file"],
      description:
        "\"workspace\" aggregates cached diagnostics across files the language server has already analyzed " +
        "(it does NOT trigger a full-project analysis); \"file\" actively syncs and waits for one file's diagnostics.",
    },
    filePath: {
      type: "string",
      description: "Workspace-relative file path. Required when scope is \"file\".",
    },
    severity: {
      type: "string",
      enum: ["error", "warning", "information", "hint"],
      description:
        "Minimum severity to include (error is most severe). Defaults to \"error\". " +
        "\"warning\" includes errors + warnings, etc.",
    },
  },
  required: ["scope"],
  additionalProperties: false,
};

export function createLspDiagnosticsTool(controller: LspController): ToolDefinition<LspDiagnosticsInput> {
  return {
    name: "lsp_diagnostics",
    description:
      "Proactively query language-server diagnostics. Use scope:\"workspace\" to see errors across files " +
      "the server has already analyzed (read-only snapshot; this is not a full-project lint — files the " +
      "server hasn't opened yet won't appear), or scope:\"file\" with filePath to force-analyze one file. " +
      "Defaults to errors only; pass severity to include warnings/info/hints. " +
      "Diagnostics after an edit are already attached to the edit result, so you only need this for " +
      "files you haven't just edited, or for a workspace-wide error overview.",
    inputSchema: lspDiagnosticsInputSchema,
    isReadOnly: true,
    isConcurrencySafe: true,

    async run(input, context): Promise<ToolResult> {
      const manager = controller.getManager();
      if (!manager) {
        return {
          content: "LSP is currently disabled. Re-enable it in Settings → LSP to use this tool.",
          isError: true,
        };
      }

      const parsed = parseInput(input);
      const minSeverity = parsed.severity ?? SEVERITY_ERROR;

      if (parsed.scope === "file") {
        if (!parsed.filePath) {
          return { content: "scope \"file\" requires a filePath.", isError: true };
        }
        const absPath = context.workspace.resolvePath(parsed.filePath);

        if (!manager.hasServerForFile(absPath)) {
          return {
            content: `No language server is configured for '${parsed.filePath}'.`,
            isError: true,
          };
        }

        let text: string;
        try {
          text = await context.workspace.readFile(parsed.filePath);
        } catch {
          return { content: `File not found or unreadable: ${parsed.filePath}`, isError: true };
        }

        const diagnostics = await manager.getFileDiagnostics(absPath, text, context.signal);
        const filtered = diagnostics.filter((d) => (d.severity ?? SEVERITY_ERROR) <= minSeverity);
        return formatFileDiagnostics(parsed.filePath, filtered);
      }

      // workspace：聚合已分析文件的缓存诊断。
      const entries = await manager.collectWorkspaceDiagnostics();
      return formatWorkspaceDiagnostics(entries, minSeverity);
    },
  };
}

function parseInput(input: LspDiagnosticsInput): {
  scope: "workspace" | "file";
  filePath?: string;
  severity?: number;
} {
  if (input.scope !== "workspace" && input.scope !== "file") {
    throw new WarpcodeError("lsp_diagnostics scope must be \"workspace\" or \"file\".");
  }
  let severity: number | undefined;
  if (input.severity !== undefined) {
    const s = SEVERITY_ORDER[input.severity];
    if (!s) throw new WarpcodeError(`lsp_diagnostics unknown severity: ${input.severity as string}`);
    severity = s;
  }
  return { scope: input.scope, filePath: input.filePath, severity };
}

/** 格式化单文件诊断：`path:line:col — severity: message`，error 优先，截断上限。 */
function formatFileDiagnostics(relativePath: string, diagnostics: Diagnostic[]): ToolResult {
  if (diagnostics.length === 0) {
    return { content: `No diagnostics at or above the requested severity in ${relativePath}.`, metadata: { scope: "file", filePath: relativePath, count: 0 } };
  }
  const sorted = sortBySeverityAndLine(diagnostics);
  const shown = sorted.slice(0, FILE_LIMIT);
  const lines = shown.map((d) => {
    const line = (d.range?.start.line ?? 0) + 1;
    const col = (d.range?.start.character ?? 0) + 1;
    return `${relativePath}:${line}:${col} — ${severityLabel(d.severity)}: ${d.message}`;
  });
  if (sorted.length > shown.length) {
    lines.push(`… and ${sorted.length - shown.length} more diagnostics.`);
  }
  return {
    content: lines.join("\n"),
    metadata: { scope: "file", filePath: relativePath, count: sorted.length, shown: shown.length },
  };
}

/**
 * 格式化 workspace 聚合诊断：按文件分组，error 优先的文件排在前面，整体截断到上限。
 * 如实提示这是"server 已分析过的文件"的快照。
 */
function formatWorkspaceDiagnostics(
  entries: Array<{ relativePath: string; diagnostics: Diagnostic[] }>,
  minSeverity: number,
): ToolResult {
  const groups = entries
    .map((entry) => {
      const diagnostics = sortBySeverityAndLine(
        entry.diagnostics.filter((d) => (d.severity ?? SEVERITY_ERROR) <= minSeverity),
      );
      return { relativePath: entry.relativePath, diagnostics, errorCount: diagnostics.filter((d) => (d.severity ?? SEVERITY_ERROR) === SEVERITY_ERROR).length };
    })
    .filter((g) => g.diagnostics.length > 0)
    // error 多的文件排前；同 error 数按文件名字典序，保证输出稳定。
    .sort((a, b) => b.errorCount - a.errorCount || a.relativePath.localeCompare(b.relativePath));

  if (groups.length === 0) {
    return {
      content:
        "No diagnostics at or above the requested severity across the files the language server has analyzed. " +
        "Note: this only covers files the server has already opened/analyzed — use scope:\"file\" for a specific file.",
      metadata: { scope: "workspace", filesReported: 0, count: 0 },
    };
  }

  const lines: string[] = [];
  let total = 0;
  let shown = 0;
  for (const group of groups) {
    if (shown >= WORKSPACE_LIMIT) break;
    lines.push(`${group.relativePath} (${group.diagnostics.length})`);
    for (const d of group.diagnostics) {
      if (shown >= WORKSPACE_LIMIT) break;
      const line = (d.range?.start.line ?? 0) + 1;
      const col = (d.range?.start.character ?? 0) + 1;
      lines.push(`  ${line}:${col} — ${severityLabel(d.severity)}: ${d.message}`);
      shown++;
    }
    total += group.diagnostics.length;
  }
  if (total > shown) {
    lines.push(`… and ${total - shown} more diagnostics across ${groups.length} files.`);
  }
  lines.push("");
  lines.push("(Snapshot of files the language server has already analyzed; not a full-project lint.)");
  return {
    content: lines.join("\n"),
    metadata: { scope: "workspace", filesReported: groups.length, count: total, shown },
  };
}

function sortBySeverityAndLine(diagnostics: Diagnostic[]): Diagnostic[] {
  return [...diagnostics].sort((a, b) => {
    const sa = a.severity ?? SEVERITY_ERROR;
    const sb = b.severity ?? SEVERITY_ERROR;
    if (sa !== sb) return sa - sb; // 数值小（error）在前
    return (a.range?.start.line ?? 0) - (b.range?.start.line ?? 0);
  });
}

function severityLabel(severity: number | undefined): string {
  switch (severity ?? SEVERITY_ERROR) {
    case SEVERITY_ERROR: return "error";
    case SEVERITY_WARNING: return "warning";
    case SEVERITY_INFORMATION: return "info";
    case SEVERITY_HINT: return "hint";
    default: return "diagnostic";
  }
}

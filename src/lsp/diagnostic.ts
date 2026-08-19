/**
 * 诊断双通道的无状态工具：去重 + 注入块格式化（spec §6.1 / §6.4）。
 *
 * 真正的缓存、pull 请求和 race-to-unblock 等待逻辑在 LspClient 内（持有连接状态）；
 * 这里只放纯函数，便于单测和跨 client 复用。
 *
 * LSP server 返回的诊断是**不可信数据**：此处对字段做结构归一化，不信任 code/source
 * 的具体形状，只取模型需要的最小信息。
 */
import type { Diagnostic } from "vscode-languageserver-types";

/** pull 单个报告请求的超时（毫秒）。lint server 偶尔很慢，5s 后降级为已有缓存。 */
export const DIAGNOSTICS_REQUEST_TIMEOUT_MS = 5_000;
/** waitForDiagnostics 整体兜底超时：绝不阻塞 turn 超过这个时长。 */
export const DIAGNOSTICS_WAIT_TIMEOUT_MS = 5_000;
/** 注入块最多展示多少条 error（其余折叠成 "... and N more"）。 */
export const MAX_DIAGNOSTICS_IN_REPORT = 20;

/** LSP DiagnosticSeverity：1=Error, 2=Warning, 3=Information, 4=Hint。 */
const SEVERITY_ERROR = 1;

/**
 * 按 (code, severity, message, source, 起始终点) 去重。
 *
 * push 和 pull 通道可能报告同一条诊断（如 tsserver push + eslint pull 都报未使用变量，
 * 或多 server 重叠），注入前去重避免重复刷屏。
 */
export function dedupeDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  const out: Diagnostic[] = [];
  for (const diag of diagnostics) {
    const key = [
      stringifyCode(diag.code),
      diag.severity ?? "",
      diag.message ?? "",
      diag.source ?? "",
      diag.range?.start?.line ?? "",
      diag.range?.start?.character ?? "",
      diag.range?.end?.line ?? "",
      diag.range?.end?.character ?? "",
    ].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(diag);
  }
  return out;
}

/** code 可能是 string | number | { value: ... }（DESCRIBE_MARKUP 等），统一成字符串。 */
function stringifyCode(code: unknown): string {
  if (code === null || code === undefined) return "";
  if (typeof code === "string" || typeof code === "number") return String(code);
  if (typeof code === "object") return String((code as { value?: unknown }).value ?? "");
  return "";
}

/** 合并 push + pull 两批诊断并去重。 */
export function mergeDiagnostics(push: Diagnostic[] | undefined, pull: Diagnostic[] | undefined): Diagnostic[] {
  return dedupeDiagnostics([...(push ?? []), ...(pull ?? [])]);
}

/**
 * 把一个文件的诊断格式化成注入给模型的 `<diagnostics>` 块（spec §6.4）。
 *
 * 只注入 error（severity=1）：warning/info 噪音大，留缓存但不进上下文。超过
 * MAX_DIAGNOSTICS_IN_REPORT 条折叠。无 error 时返回空字符串（调用方据此不追加任何内容）。
 *
 * @param relativePath 相对于 workspace root 的路径，原样放进 file 属性，方便模型定位。
 * @param diagnostics  合并去重后的诊断。
 */
export function formatDiagnosticsReport(relativePath: string, diagnostics: Diagnostic[]): string {
  const errors = diagnostics.filter((d) => (d.severity ?? SEVERITY_ERROR) === SEVERITY_ERROR);
  if (errors.length === 0) return "";

  const shown = errors.slice(0, MAX_DIAGNOSTICS_IN_REPORT);
  const lines = shown.map((d) => {
    const line = (d.range?.start?.line ?? 0) + 1; // 1-based
    const col = (d.range?.start?.character ?? 0) + 1;
    const source = d.source ? `(${d.source}) ` : "";
    // message 规范上是 string，但类型允许 MarkupContent；统一取纯文本。
    const raw = typeof d.message === "string"
      ? d.message
      : ((d.message as { value?: string } | undefined)?.value ?? "");
    // 压成单行避免破坏块结构。
    const message = raw.replace(/\s*\n\s*/g, " ").trim();
    return `ERROR [${line}:${col}] ${source}${message}`;
  });

  const remaining = errors.length - shown.length;
  if (remaining > 0) lines.push(`... and ${remaining} more`);

  return [`<diagnostics file="${relativePath}">`, ...lines, "</diagnostics>"].join("\n");
}

/**
 * 从原始（可能是非标准形状的）LSP 诊断数组里安全地取出我们需要的字段。
 * server 返回是不可信数据：缺字段时填默认值，不抛错。
 */
export function normalizeDiagnostics(raw: unknown): Diagnostic[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    const d = (item ?? {}) as Record<string, unknown>;
    const range = (d.range ?? {}) as Record<string, unknown>;
    const start = (range.start ?? {}) as Record<string, unknown>;
    const end = (range.end ?? start ?? {}) as Record<string, unknown>;
    return {
      message: typeof d.message === "string" ? d.message : "",
      severity: typeof d.severity === "number" ? d.severity : SEVERITY_ERROR,
      source: typeof d.source === "string" ? d.source : undefined,
      code: (typeof d.code === "string" || typeof d.code === "number") ? d.code : undefined,
      range: {
        start: { line: Number(start.line) || 0, character: Number(start.character) || 0 },
        end: { line: Number(end.line) || 0, character: Number(end.character) || 0 },
      },
    } as Diagnostic;
  });
}

/**
 * WorkspaceDiagnosticsInjector：每轮（按需）生成 <workspace_diagnostics> 动态段（v1.2 第 4 层）。
 *
 * 与 lsp_diagnostics 工具的区别：
 *  - 工具是"模型主动拉"（想查时才调用，可查 file/workspace、可带 severity）；
 *  - 本注入器是"每轮自动塞"——把当前工作区里 server 已分析出的 error 作为一条动态 system
 *    尾消息注入，让模型不调用工具也能看到"项目现在有哪些错误"，从而主动去修。
 *
 * 为什么是动态段而不是静态段：错误集合每轮都在变（编辑/修复后增减），不能进 prompt-cached
 * 的静态前缀；照 todo/MCP 的做法，裁剪后在 messages 末尾追加一条 system 消息。
 *
 * 三个降噪机制（防止每轮重复刷同样的错误污染上下文）：
 *   1. LRU "已投递"集合：某文件的诊断指纹投递过就不再重复，直到它变化或被挤出 LRU；
 *   2. 30s 节流：两次 build 之间至少间隔 30s（时间窗内即使有新错误也等下次窗口）；
 *   3. 500ms 预算：build 整体竞速超时，超时返回 null（诊断是锦上添花，绝不能拖慢主循环）。
 *
 * 只包含 error（severity=1）：warning/info/hint 噪音大、数量多，留给工具按需查。上限 30 条。
 */
import type { Diagnostic } from "vscode-languageserver-types";

import type { LlmMessage } from "../../llm/provider.js";
import { generateMessageId } from "../../llm/message-id.js";

const SEVERITY_ERROR = 1;
/** 单轮最多注入多少条 error（按文件 error 数排序）。 */
const MAX_ENTRIES = 30;
/** 两次 build 的最小间隔（毫秒）。 */
const THROTTLE_MS = 30_000;
/** 整体竞速预算（毫秒）。诊断收集是 best-effort，不能拖慢模型调用。 */
const BUDGET_MS = 500;
/** "已投递"指纹的 LRU 容量：超过后最久未变化的文件被挤出，下次重新投递。 */
const LRU_CAPACITY = 200;

/** 注入器依赖的最小 LSP 能力面（由 LspManager 实现；用窄接口避免反向依赖）。 */
export interface WorkspaceDiagnosticsSource {
  collectWorkspaceDiagnostics(signal?: AbortSignal): Promise<Array<{ relativePath: string; diagnostics: Diagnostic[] }>>;
}

/**
 * 把已构建好的 workspace 诊断文本注入为一条 system 尾消息。
 *
 * 纯函数，照 injectMcpState/injectTodoState 形态：追加消息、不打断 tool_use/tool_result 配对。
 * text 为空时返回原数组引用（调用方据此判断是否记段）。
 */
export function injectWorkspaceDiagnostics(messages: LlmMessage[], text: string): LlmMessage[] {
  const trimmed = text.trim();
  if (!trimmed) return messages;
  const message: LlmMessage = {
    id: generateMessageId(),
    role: "system",
    content: [{ type: "text", text: trimmed }],
  };
  return [...messages, message];
}

export class WorkspaceDiagnosticsInjector {
  /** 已投递过的 (relativePath -> 诊断指纹)；用 Map 维持插入序实现 LRU。 */
  private delivered = new Map<string, string>();
  /** 上次 build 的时间戳；-Infinity 表示"从未 build"，首轮不被节流。 */
  private lastBuildAt = Number.NEGATIVE_INFINITY;

  /**
   * 文件写入/编辑后调用：把该文件的已投递指纹清掉，并跳过剩余节流窗，让它下次 build
   * 立即重新评估。编辑是"错误可能已变化"的强信号：修复后错误消失（结果为空）不会重复
   * 投递空段；重新引入错误会因指纹变化再次出现。
   */
  invalidateFile(relativePath: string): void {
    this.delivered.delete(relativePath);
    this.lastBuildAt = Number.NEGATIVE_INFINITY;
  }

  /** 清空所有已投递记忆（配置重开/项目切换时用）。 */
  reset(): void {
    this.delivered.clear();
    this.lastBuildAt = 0;
  }

  /**
   * 构建本轮诊断段文本。
   *
   * @param turnCount 当前轮次（仅用于节流判断的参考，未直接使用）
   * @param now 当前时间戳（毫秒），由调用方注入便于测试（脚本里 Date.now 被禁时也可测）
   * @param signal 外部中断信号
   * @returns 段文本（含 <workspace_diagnostics> 包裹）；节流中/无新错误/超时时返回 null
   */
  async build(
    source: WorkspaceDiagnosticsSource,
    now: number,
    signal?: AbortSignal,
  ): Promise<string | null> {
    // 30s 节流：时间窗内直接跳过（不查询、不投递）。
    if (now - this.lastBuildAt < THROTTLE_MS) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BUDGET_MS);
    signal?.addEventListener("abort", () => controller.abort(), { once: true });

    let entries: Array<{ relativePath: string; diagnostics: Diagnostic[] }>;
    try {
      entries = await source.collectWorkspaceDiagnostics(controller.signal);
    } catch {
      // 超时/中断/任何失败：best-effort 返回 null，不影响主循环。
      return null;
    } finally {
      clearTimeout(timer);
    }

    this.lastBuildAt = now;

    // 只取 error；按文件统计 error 数（排序用）并构建指纹。
    const candidates = entries
      .map((entry) => {
        const errors = entry.diagnostics.filter((d) => (d.severity ?? SEVERITY_ERROR) === SEVERITY_ERROR);
        return { relativePath: entry.relativePath, errors, errorCount: errors.length };
      })
      .filter((c) => c.errorCount > 0)
      .sort((a, b) => b.errorCount - a.errorCount || a.relativePath.localeCompare(b.relativePath));

    // 过滤掉"投递过且指纹未变"的文件；同时把仍出现的文件 touch 到 LRU 末尾（保持新鲜度）。
    const fresh: typeof candidates = [];
    for (const c of candidates) {
      const fingerprint = fingerprintFor(c.relativePath, c.errors);
      const prior = this.delivered.get(c.relativePath);
      if (prior === fingerprint) {
        // 已投递且未变化：touch LRU 顺序后跳过（不重复刷）。
        this.delivered.delete(c.relativePath);
        this.delivered.set(c.relativePath, fingerprint);
        continue;
      }
      fresh.push(c);
    }

    if (fresh.length === 0) return null;

    // 渲染上限 30 条（按文件展开，单文件可多条；计数到上限即停）。
    const lines: string[] = [];
    let count = 0;
    for (const c of fresh) {
      if (count >= MAX_ENTRIES) break;
      lines.push(`${c.relativePath} (${c.errorCount} error${c.errorCount > 1 ? "s" : ""})`);
      for (const d of c.errors) {
        if (count >= MAX_ENTRIES) break;
        const line = (d.range?.start.line ?? 0) + 1;
        const col = (d.range?.start.character ?? 0) + 1;
        lines.push(`  ${line}:${col} — ${singleLine(messageText(d.message))}`);
        count++;
      }
      // 记录该文件指纹（即便因上限没渲染完，也视为本轮已投递，避免下轮重复头部）。
      this.markDelivered(c.relativePath, fingerprintFor(c.relativePath, c.errors));
    }

    return [
      "<workspace_diagnostics>",
      "Current workspace errors reported by the language server (files it has already analyzed; " +
        "this is not a full-project lint). Errors already shown in a previous turn are omitted until they change.",
      ...lines,
      "</workspace_diagnostics>",
    ].join("\n");
  }

  /** 记录已投递指纹并维护 LRU 容量。 */
  private markDelivered(relativePath: string, fingerprint: string): void {
    this.delivered.delete(relativePath);
    this.delivered.set(relativePath, fingerprint);
    // Map 按插入序：超出容量时删掉最早插入（最久未 touch）的条目。
    while (this.delivered.size > LRU_CAPACITY) {
      const oldest = this.delivered.keys().next().value;
      if (oldest === undefined) break;
      this.delivered.delete(oldest);
    }
  }
}

/** 把诊断消息压成单行，避免某条 message 带换行把列表格式撑乱。 */
function singleLine(message: string): string {
  return message.replace(/\s+/g, " ").trim();
}

/**
 * 取诊断 message 纯文本：vscode-languageserver-types 里 message 类型是 string | MarkupContent
 * （部分 server 会发 markdown 形状），这里统一取字符串，MarkupContent 取其 value。
 */
function messageText(message: Diagnostic["message"]): string {
  if (typeof message === "string") return message;
  return message?.value ?? "";
}

/** 单个文件诊断集合的稳定指纹：行:列 + message 拼接后哈希。 */
function fingerprintFor(relativePath: string, errors: Diagnostic[]): string {
  const key = errors
    .map((d) => `${d.range?.start.line ?? 0}:${d.range?.start.character ?? 0}:${messageText(d.message)}`)
    .join("|");
  return `${relativePath}#${hashString(key)}`;
}

/** 轻量 FNV-1a 32 位哈希（诊断指纹不需要加密强度，只要快且稳定）。 */
function hashString(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

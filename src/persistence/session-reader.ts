import { readFile } from "node:fs/promises";
import path from "node:path";
import type { LlmMessage } from "../llm/provider.js";
import type { SessionLogEvent } from "./session-log.js";

/**
 * 会话日志目录（与 session-log.ts 保持一致）。
 */
const DEFAULT_SESSION_DIR = path.join(".loopforge", "sessions");

/**
 * 获取会话目录路径。
 */
function getSessionsDir(cwd: string): string {
  return path.join(cwd, DEFAULT_SESSION_DIR);
}

/**
 * 获取 JSONL 文件路径。
 */
function getJsonlPath(sessionId: string, cwd: string): string {
  return path.join(getSessionsDir(cwd), `${sessionId}.jsonl`);
}

/**
 * 解析会话 JSONL 文件，返回所有事件。
 *
 * 健壮性设计：
 * - 文件不存在 → 返回空数组
 * - 某一行 JSON 解析失败 → 跳过该行，继续解析后续行
 * - 末行截断（崩溃场景）→ 跳过坏行，保留已成功解析的部分
 *
 * @param sessionId - 会话 ID
 * @param options.cwd - 工作区根目录，默认 process.cwd()
 */
export async function readSessionEvents(
  sessionId: string,
  options?: { cwd?: string }
): Promise<SessionLogEvent[]> {
  const cwd = options?.cwd ?? process.cwd();
  const filePath = getJsonlPath(sessionId, cwd);

  try {
    const content = await readFile(filePath, "utf8");
    const lines = content.trim().split("\n");
    const events: SessionLogEvent[] = [];

    for (const line of lines) {
      if (!line.trim()) continue;

      try {
        const event = JSON.parse(line) as SessionLogEvent;
        events.push(event);
      } catch {
        // 跳过无法解析的行（崩溃场景的截断）
        continue;
      }
    }

    return events;
  } catch {
    // 文件不存在，返回空数组
    return [];
  }
}

/**
 * 从会话事件流中重建 LLM 上下文。
 *
 * 只保留 type 为 "message" 的事件，跳过生命周期事件（session_start）、
 * 工具过程事件（tool_call/tool_result）和 Hook 审计事件（hook_execution）。
 *
 * 注意：tool_result 已经被包装成 message 事件回灌给模型，所以这里直接用 message 即可。
 */
export function rebuildMessages(events: SessionLogEvent[]): LlmMessage[] {
  return events
    .filter((e): e is Extract<SessionLogEvent, { type: "message" }> => e.type === "message")
    .map((e) => e.message);
}

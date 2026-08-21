/**
 * v1.2.1 PR 4：workspace_activity 动态段注入。
 *
 * 与 todo / plan-mode / workspace-diagnostics / mcp 同一形态：
 *  - 纯函数 (messages, payload, now) → messages
 *  - 没东西可注入时返回原 messages（identity 检查由 caller 决定）
 *  - 注入时 append 一条 system 消息到末尾
 *
 * 重要位置：放在 workspace-diagnostics 之后、mcp 之前（与 v1.2.0 设计保持一致——
 * 与历史相关的诊断信息靠近末尾让模型最关注）。
 *
 * 实现要点：
 *  - activeEditor 单独一行（最高优先级信息）
 *  - recentFiles 限制 8 条（与 compact 风格的 brief 匹配）
 *  - 时间用 `formatRelativeTime` 渲染（独立模块，便于测试）
 *  - 段体 ≤ 300B（与 todo 段同一档）
 */
import { generateMessageId } from "../../llm/message-id.js";
import type { LlmMessage } from "../../llm/provider.js";
import type { WorkspaceActivity } from "../../runtime/types.js";
import { formatRelativeTime } from "./format.js";

const MAX_RECENT_FILES_IN_SECTION = 8;

/**
 * 把 workspaceActivity 渲染成 system 段并 append 到 messages 末尾。
 * Returns the original array if there's nothing to inject (avoid unnecessary
 * message id generation + LlmMessage allocation).
 */
export function injectWorkspaceActivity(
  messages: LlmMessage[],
  activity: WorkspaceActivity | null,
  now: number,
): LlmMessage[] {
  if (!activity) return messages;
  if (!activity.activeEditor && activity.recentFiles.length === 0) return messages;

  const lines: string[] = ["<workspace_activity>"];
  if (activity.activeEditor) {
    const a = activity.activeEditor;
    lines.push(`Active editor: ${a.path}:${a.line} (${a.languageId})`);
  }
  if (activity.recentFiles.length > 0) {
    lines.push("Recently opened:");
    for (const r of activity.recentFiles.slice(0, MAX_RECENT_FILES_IN_SECTION)) {
      lines.push(`  - ${r.path} (${formatRelativeTime(r.openedAt, now)})`);
    }
  }
  lines.push("</workspace_activity>");

  return [
    ...messages,
    {
      id: generateMessageId(),
      role: "system",
      content: [{ type: "text", text: lines.join("\n") }],
    },
  ];
}

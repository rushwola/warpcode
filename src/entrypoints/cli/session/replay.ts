import { readSessionEvents } from "../../../persistence/session-reader.js";
import { readSessionMetadata } from "../../../persistence/session-metadata.js";
import type { SessionLogEvent } from "../../../persistence/session-log.js";

/**
 * 回放指定会话。
 *
 * 按顺序展示整个会话过程：消息、工具调用、工具结果。
 * 只读，不调用模型，不执行工具。
 *
 * @param sessionId - 要回放的会话 ID
 * @param cwd - 工作区根目录（session log 存储位置）
 */
export async function runReplaySession(
  sessionId: string,
  cwd?: string,
): Promise<void> {
  // 读取 metadata
  const meta = await readSessionMetadata(sessionId, cwd ? { cwd } : undefined);
  if (!meta) {
    console.error(`会话不存在: ${sessionId}`);
    process.exit(1);
    return;
  }

  // 读取所有事件
  const events = await readSessionEvents(sessionId, cwd ? { cwd } : undefined);
  if (events.length === 0) {
    console.log("该会话暂无记录");
    return;
  }

  // 打印头部
  const displayName = meta.name ?? meta.id;
  const createdAt = new Date(meta.createdAt).toLocaleString("zh-CN");

  console.log("══════════════════════════════════════════════════");
  console.log(`📼 回放会话: ${displayName}`);
  console.log(`   创建时间: ${createdAt}`);
  console.log(`   模型: ${meta.model}`);
  console.log(`   共 ${meta.turnCount} 轮对话`);
  console.log("══════════════════════════════════════════════════");
  console.log();

  // 按顺序回放事件
  let messageCount = 0;
  let toolCallCount = 0;
  let hookCount = 0;

  for (const event of events) {
    switch (event.type) {
      case "session_start":
        // 不展示生命周期事件，但打印分隔线
        console.log("─── 会话开始 ───");
        console.log();
        break;

      case "message": {
        messageCount++;
        const msg = event.message;
        const role = msg.role === "user" ? "👤 用户" : "🤖 助手";

        console.log(`${role}:`);

        if (msg.content) {
          for (const part of msg.content) {
            if (part.type === "text") {
              console.log(`  ${part.text}`);
            }
          }
        }

        console.log();
        break;
      }

      case "tool_call": {
        toolCallCount++;
        const tc = event.toolCall;
        console.log(`🔧 调用工具: ${tc.name}`);
        console.log(`   参数: ${JSON.stringify(tc.input, null, 2).replace(/\n/g, "\n   ")}`);
        console.log();
        break;
      }

      case "tool_result": {
        const tr = event.toolResult;
        const status = tr.isError ? "❌ 失败" : "✅ 成功";
        const content =
          typeof tr.content === "string"
            ? tr.content.length > 500
              ? tr.content.slice(0, 500) + " ... (已截断)"
              : tr.content
            : JSON.stringify(tr.content);

        console.log(`${status} 工具结果:`);
        console.log(`  ${content}`);
        console.log();
        break;
      }

      case "hook_execution": {
        hookCount++;
        const execution = event.execution;
        const status = execution.outcome === "success" ? "✅" : "⚠️";
        console.log(
          `${status} Hook ${execution.hookEvent}: ${execution.hookName} ` +
            `(${execution.outcome}, ${execution.durationMs}ms)`,
        );
        const errorPreview = execution.stderrPreview || execution.stdoutPreview;
        if (execution.outcome !== "success" && errorPreview) {
          console.log(`  ${errorPreview}`);
        }
        console.log();
        break;
      }

      case "permission_mode_change": {
        // v0.16.1：回放时展示权限模式切换（进入/退出 Plan Mode）。
        const arrow = `${event.from} → ${event.to}`;
        const label = event.to === "plan" ? "⏸ enter Plan Mode" : "▶ exit Plan Mode";
        console.log(`  🔒 ${label}  (${arrow}, ${event.reason})`);
        console.log();
        break;
      }
    }
  }

  console.log("══════════════════════════════════════════════════");
  console.log(
    `回放完成！共 ${messageCount} 条消息，${toolCallCount} 次工具调用，${hookCount} 次 Hook 执行`,
  );
}

/**
 * record（记录）段：把单次工具调用的 outcome 收进 qi.results，并投影 toolCallFinished。
 *
 * 这是工具脉三槽的统一收口点：正常执行、未知工具、执行异常、（M4 的）权限短路拒绝
 * 都会在这里入 results，保证 fu 段折回时每个模型发出的 tool_call 都有且只有一个
 * 配对的 tool_result（API 合法性要求，也是红线 6 的落地）。
 *
 * 事件载荷刻意不带正文：完整内容在 sessions 桶可查，事件通道只传 UI 卡片需要的
 * 最小字段，保持 WS 帧小尺寸（见 contract/events.ts 字段注释）。
 */
import type { ProjectionBus } from "../../../contract/events.js";
import type { Qi, SegmentHandler } from "../../../kernel/index.js";
import type { ToolTurnQi } from "../types.js";

/**
 * 工具脉统一收口动作：outcome 入 qi.results + 投影 toolCallFinished。
 *
 * 导出给权限针复用：short-circuit 拒绝跳得过 record 段，却跳不过"每个模型发出的
 * tool_call 都必须有配对 tool_result"的 transcript 纪律（API 合法性 + 红线 6）。
 * 拒绝方在针内调本助手完成与 record 段逐字一致的收口，避免两处实现漂移。
 */
export function commitToolOutcome(rawQi: Qi): void {
  const qi = rawQi as unknown as ToolTurnQi;
  const state = qi.toolExecution;
  const outcome = state.outcome;

  // claim/guardedExecute/权限针三路必有一路写 outcome；缺失说明装配被破坏，loud fail。
  if (!outcome) {
    throw new Error("record 段缺少 outcome：guardedExecute 未收口（工具脉装配错误？）");
  }

  if (!qi.results) qi.results = [];
  qi.results.push(outcome);

  const projection = qi.zang.projection as ProjectionBus;
  projection.emit("toolCallFinished", {
    toolCallId: outcome.toolCallId,
    name: outcome.name,
    isError: outcome.isError === true,
    // 按字符串 length 估算字节规模，不引 Buffer 编码（浏览器/webview 场景没有 Buffer）。
    outputBytes: outcome.content.length,
    redacted: outcome.metadata?.redacted === true,
    truncated: outcome.metadata?.truncated === true,
  });
}

export const recordSegment: SegmentHandler = (rawQi) => {
  commitToolOutcome(rawQi);
};

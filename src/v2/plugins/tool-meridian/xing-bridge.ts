/**
 * xing 桥接段：replaceSegment("central", "xing") 的替换者，中脉与工具脉的衔接点。
 *
 * α2 的 xing 是"见到 tool_calls 就 loud fail"的占位闸门；本桥接段接管同一槽位后，
 * 中脉的行段变成"对每个 tool_call 串行跑一遍工具脉"。这是嵌套经络的第一个实例：
 * central（depth 1）→ tool（depth 2），恰好顶到 MAX_MERIDIAN_DEPTH=2 的上限，
 * 工具 execute 内再跑异名经络会被内核顶格拒绝（M7 e2e 固化）。
 *
 * 串行而非并发：α3 明确不做工具并发——tool_call 之间共享同一条 messages，
 * 并发写 qi.results 会破坏配对顺序；并发是未来独立版本的议题。
 */
import type { Kernel, SegmentHandler } from "../../kernel/index.js";
import { TOOL_MERIDIAN, type ToolTurnQi } from "./types.js";

export function createXingBridge(kernel: Kernel): SegmentHandler {
  return async (rawQi) => {
    const qi = rawQi as unknown as ToolTurnQi;
    const calls = qi.decision?.toolCalls ?? [];

    for (const call of calls) {
      // 每个调用前重置工具脉命名空间：上一调用的 outcome 已被 record 段收进
      // qi.results，新状态保证工具脉各段读到的永远只是当前这一个 tool_call。
      qi.toolExecution = { call };
      await kernel.runMeridian(TOOL_MERIDIAN, qi);
    }
  };
}

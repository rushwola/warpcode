/**
 * xing（行）段：α2 占位段，工具脉到来前的安全闸门。
 *
 * α2 没有工具执行能力：模型若返回 tool_calls，唯一正确行为是 loud fail，
 * 绝不能静默丢弃工具请求让模型误以为工具已执行。α3 工具脉将用
 * replaceSegment("central", "xing", ...) 接管本槽位，届时本段体自动成为
 * 复出兜底（外围针栈不受 replaceSegment 影响）。
 */
import type { TurnQi } from "../../../contract/qi.js";

export function xingSegment(qi: TurnQi): void {
  const toolCalls = qi.decision?.toolCalls ?? [];
  if (toolCalls.length > 0) {
    const names = toolCalls.map((call) => call.name).join(", ");
    throw new Error(
      `α2 无工具脉，tool_calls 无法执行（${names}）；α3 由工具脉 replaceSegment 接管`,
    );
  }
}

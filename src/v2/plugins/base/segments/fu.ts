/**
 * fu（复）段：把谋段产物复归为对话历史。
 *
 * decision.message 是模型可见上下文的 source of truth（即使 text_delta 已经
 * 投影给 UI，落历史/可回放的仍只能是完整消息——红线 6：模型可见物必先进消息）。
 * α2 无工具结果可并轨；α3 的 tool_result 回灌、RC1 的落盘钩子都挂本槽位。
 */
import type { TurnQi } from "../../../contract/qi.js";
import type { SessionsZang } from "../../core-zang/sessions.js";

export function fuSegment(qi: TurnQi): void {
  const decision = qi.decision;
  // 正常链路上 mou 必已写 decision；缺失只可能是经络装配被误改，loud fail。
  if (!decision) {
    throw new Error("fu 段缺少 qi.decision：mou 段未产出谋段产物（经络装配错误？）");
  }

  qi.messages.push(decision.message);
  (qi.zang.sessions as SessionsZang).append(qi.turn.id, decision.message);
}

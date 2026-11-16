/**
 * fu（复）段：把谋段产物复归为对话历史。
 *
 * decision.message 是模型可见上下文的 source of truth（即使 text_delta 已经
 * 投影给 UI，落历史/可回放的仍只能是完整消息——红线 6：模型可见物必先进消息）。
 *
 * α3 起承担工具结果并轨：本 step 工具脉 record 段收进 qi.results 的每个 ToolOutcome，
 * 折回成一条 role=user、content 为 tool_result 块数组的消息（对齐 v1 run-agent 的
 * 单消息多块形状），紧跟在 assistant 的 tool_call 消息之后，保证 API 合法性——
 * 每个 tool_call id 都有且仅有一个配对 tool_result。折回后清空 results，
 * 防最终回答 step（无工具调用）把同一批结果重复回灌。RC1 的落盘钩子也挂本槽位。
 */
import { generateMessageId } from "../../../../llm/message-id.js";
import type { LlmMessage, LlmToolResultContent } from "../../../../llm/provider.js";
import type { TurnQi } from "../../../contract/qi.js";
import type { SessionsZang } from "../../core-zang/sessions.js";

export function fuSegment(qi: TurnQi): void {
  const decision = qi.decision;
  // 正常链路上 mou 必已写 decision；缺失只可能是经络装配被误改，loud fail。
  if (!decision) {
    throw new Error("fu 段缺少 qi.decision：mou 段未产出谋段产物（经络装配错误？）");
  }

  const sessions = qi.zang.sessions as SessionsZang;

  qi.messages.push(decision.message);
  sessions.append(qi.turn.id, decision.message);

  // 无工具结果的 step（纯文本回答）与 α2 行为逐字节一致：不产生额外消息。
  const outcomes = qi.results ?? [];
  if (outcomes.length > 0) {
    const content: LlmToolResultContent[] = outcomes.map((outcome) => ({
      type: "tool_result",
      toolCallId: outcome.toolCallId,
      content: outcome.content,
      ...(outcome.isError !== undefined ? { isError: outcome.isError } : {}),
      ...(outcome.metadata ? { metadata: outcome.metadata } : {}),
    }));

    const foldback: LlmMessage = {
      id: generateMessageId(),
      role: "user",
      content,
    };

    // 红线 6：模型可见物先进消息——qi.messages 与 sessions 桶同写，replay 才合法。
    qi.messages.push(foldback);
    sessions.append(qi.turn.id, foldback);

    // 清空：每个 step 的 outcomes 只折回一次，多 step turn 的最终回答 step 不会重复回灌。
    qi.results = [];
  }
}


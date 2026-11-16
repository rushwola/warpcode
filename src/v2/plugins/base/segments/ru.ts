/**
 * ru（入）段：认领本轮用户输入。
 *
 * 把 turnRunner 造气时写入 qi.userText 的原文封装成 user LlmMessage，
 * 同时写两处——qi.messages（本轮模型可见上下文）与 sessions 脏腑（按 turnId
 * 留存、供回放/测试读取）。α2 只处理新消息，"中断重发"分支留待后续版本。
 *
 * α3 多 step 幂等：一个 turn 里中脉会被驱动跑多遍（工具结果回灌后再推理），
 * 每遍都从 ru 进入。用户消息只能在首 step 封一次，否则第二轮模型会看到重复 user。
 */
import { generateMessageId } from "../../../../llm/message-id.js";
import type { LlmMessage } from "../../../../llm/provider.js";
import type { TurnQi } from "../../../contract/qi.js";
import type { SessionsZang } from "../../core-zang/sessions.js";

export function ruSegment(qi: TurnQi): void {
  // 续跑幂等：turnRunner 先自增 step.index 再跑经络，首 step 为 1；index>1 说明
  // 用户消息早在首 step 封过，直接返回。阈值必须是 >1 而非 >=1——base 单测直接跑
  // runMeridian 时 index=0，那条"缺 userText loud fail"路径仍需生效。
  if (qi.step.index > 1) return;

  // userText 由驱动在造气期写入；缺失说明装配/驱动接线错误，loud fail 而非静默发空消息。
  if (qi.userText === undefined) {
    throw new Error("ru 段缺少 qi.userText：turnRunner 造气时必须写入用户原文");
  }

  const message: LlmMessage = {
    id: generateMessageId(),
    role: "user",
    content: [{ type: "text", text: qi.userText }],
  };

  qi.messages.push(message);
  // sessions 是内存消息桶；fu 段还会把 assistant 回复 append 到同一个 turnId。
  (qi.zang.sessions as SessionsZang).append(qi.turn.id, message);

  // 封消息后清空原文：主防线是上面的 step 阈值，这里防止任何旁路在续跑 step 重读 userText。
  qi.userText = undefined;
}


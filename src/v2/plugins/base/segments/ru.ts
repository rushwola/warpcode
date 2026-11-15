/**
 * ru（入）段：认领本轮用户输入。
 *
 * 把 turnRunner 造气时写入 qi.userText 的原文封装成 user LlmMessage，
 * 同时写两处——qi.messages（本轮模型可见上下文）与 sessions 脏腑（按 turnId
 * 留存、供回放/测试读取）。α2 只处理新消息，"中断重发"分支留待后续版本。
 */
import { generateMessageId } from "../../../../llm/message-id.js";
import type { LlmMessage } from "../../../../llm/provider.js";
import type { TurnQi } from "../../../contract/qi.js";
import type { SessionsZang } from "../../core-zang/sessions.js";

export function ruSegment(qi: TurnQi): void {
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
}

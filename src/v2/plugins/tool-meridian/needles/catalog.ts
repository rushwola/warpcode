/**
 * 工具目录针：中脉 before:cai 穴道上的 insert 针（α3 核心设计三，spec §6）。
 *
 * 解决的问题：OpenAI 兼容协议的原生 tools 字段是请求级散字段，不进消息历史，
 * 回放时无法重建——红线 6 要求"一切模型可见物必先进 messages"。α3 采用双轨：
 * - 消息轨（真相，本针）：把完整工具目录渲染成一条 system 消息 push 进
 *   qi.messages 并 sessions.append，可回放、可审计、session log 自包含；
 * - 协议轨（投影，mou 段）：读同一注册表的 schemas() 透传 streamChat({tools})，
 *   让 API 原生产出结构化 tool_calls 块。两轨在同一 turn 装配快照内派生，
 *   一致性由 catalog-needle 单测逐字段断言锁住。
 *
 * 幂等用 marker id 内容寻址（`tool-catalog:<turnId>`），不引入 per-turn Map：
 * 一个 turn 的中脉会跑多遍（工具结果回灌后再推理），但消息本来就跨 step 累积，
 * 判据完全落在消息通道里，replay 行为天然一致，也免掉 after:he 清理义务。
 *
 * 降级语义：工具脉未装载（zang.try 缺 "tools"）或注册表为空时直接放行，
 * 人体退化为 α2 纯对话，不发空目录、不报错。
 */
import type { LlmMessage, LlmToolDefinition } from "../../../../llm/provider.js";
import type { NeedleHandler } from "../../../kernel/index.js";
import type { TurnQi } from "../../../contract/qi.js";
import type { SessionsZang } from "../../core-zang/sessions.js";
import type { ToolRegistryZang } from "../types.js";

/** marker id 前缀；完整 id 为 `<前缀>:<turnId>`，导出供测试断言命名规则。 */
export const CATALOG_MARKER_PREFIX = "tool-catalog";

/**
 * 渲染消息轨目录：<available_tools> 包裹的 JSON 数组 + 三行简短使用教育。
 * 长说明书（v1 bash-prompt 那类）归各工具自己的 description，这里刻意保持简短，
 * 避免每个 turn 固定烧掉一大块上下文。导出供单测直接断言文案结构。
 */
export function renderCatalog(schemas: LlmToolDefinition[]): string {
  return [
    "<available_tools>",
    JSON.stringify(schemas, null, 2),
    "</available_tools>",
    "工具调用约定：",
    "1. 需要调用工具时输出 tool_calls 块，不要在普通文本里模拟工具调用或编造工具结果；",
    "2. 入参严格按各工具 inputSchema 传 JSON 对象，未知字段不要杜撰；",
    "3. 工具返回错误是正常反馈：读懂后换路或向用户说明，不要原样重试被拒绝的危险命令。",
  ].join("\n");
}

export function createCatalogNeedle(): NeedleHandler {
  return async (rawQi, next) => {
    const qi = rawQi as unknown as TurnQi;
    const marker = `${CATALOG_MARKER_PREFIX}:${qi.turn.id}`;

    // 续跑 step 幂等：同 turn 第二遍起中脉，目录消息早已在消息通道里。
    if (qi.messages.some((message) => message.id === marker)) {
      await next();
      return;
    }

    // 工具脉未装载：try 对缺失 key 返回 undefined 而非抛错（能力开关型脏腑读法）。
    const toolsZang = qi.zang.try("tools") as ToolRegistryZang | undefined;
    if (!toolsZang) {
      await next();
      return;
    }

    const schemas = await toolsZang.schemas();
    if (schemas.length === 0) {
      // 空注册表不发空目录：没有工具时目录消息纯属上下文噪声。
      await next();
      return;
    }

    const message: LlmMessage = {
      id: marker,
      role: "system",
      content: [{ type: "text", text: renderCatalog(schemas) }],
    };
    qi.messages.push(message);
    // 红线 6 双写：气上消息与 sessions 桶同构，replay/审计看到的就是模型当时看到的。
    (qi.zang.sessions as SessionsZang).append(qi.turn.id, message);

    await next();
  };
}

/**
 * 安全针：工具脉 after:guardedExecute 穴道上的 wrap 针（α3 核心设计五，spec §8.1）。
 *
 * 职责是给所有 DIY 工具铺一块统一的安全地板，加工顺序固定为"先脱敏、后截断"：
 * 1. redactSecrets 启发式打码疑似密钥，命中在 metadata 记 redacted: true；
 * 2. 整条 outcome 正文超过 64KB（UTF-8 字节）时只保留头段，附含原始字节数的
 *    省略标记，metadata 记 truncated: true；
 * 3. 契约要求 content 必须是字符串，非字符串正文视为工具实现缺陷，转 isError。
 *
 * 时序（为什么加工发生在 await next() 之前而不是之后）：
 * 洋葱链是扁平的——capture() 产出的次序是 before 针 → guardedExecute 段 →
 * after 针（本针）→ record 段。处理器被调用时 guardedExecute 段已经执行完，
 * outcome 已就位；而 next() 通向的下游正是 record 段（commitToolOutcome：
 * push qi.results + 投影 toolCallFinished，其 redacted/truncated 标志与
 * outputBytes 全部读 outcome 的当前值）。若等 next() 回来再加工，record 早已
 * 把未脱敏正文折回、投出错误标志。因此 after-slot 针的"上行加工"在物理上
 * 必须写在 next() 之前，这也保证 fu 段（更下游的中脉槽位）永远看不到未加工正文。
 *
 * v1 是在 executor 回灌前手工调 redaction，DIY 工具作者可能忘记调；v2 把同一
 * 纪律做成挂载机制，工具自动受保护，无法绕过（spec §8.1 的设计意图）。
 */
import type { ToolOutcome } from "../../../contract/qi.js";
import type { NeedleHandler } from "../../../kernel/index.js";
import { MAX_BASH_OUTPUT_BYTES } from "../safety/limits.js";
import { redactSecrets } from "../safety/secret-redaction.js";
import type { ToolTurnQi } from "../types.js";

export interface SafetyNeedleOptions {
  /**
   * 正文保留上限（UTF-8 字节）；生产缺省取 safety/limits.ts 的 64KB 镜像常量，
   * 测试可调小以避免构造超长字符串。
   */
  maxBytes?: number;
}

/**
 * 单个 outcome 的纯函数加工：不碰 qi，只吃/产 ToolOutcome，便于单测精确构造。
 * 无条件返回新对象（不原地改 outcome），保持"气上数据沿链不可变替换"的阅读习惯。
 */
function sanitize(outcome: ToolOutcome, maxBytes: number): ToolOutcome {
  // 契约层 ToolResult.content 必须是字符串。非字符串只可能来自破坏形状的工具实现，
  // 畸形正文不许进入消息轨：转 isError outcome，让模型与用户可见地失败，而不是
  // 靠 JSON 序列化在 fu 段静默变成奇怪文本。
  if (typeof outcome.content !== "string") {
    return {
      ...outcome,
      content: `工具实现缺陷：安全针收到非字符串正文（${typeof outcome.content}），已拒绝折回`,
      isError: true,
      metadata: {
        ...(outcome.metadata ?? {}),
        reason: "non_string_content",
      },
    };
  }

  let content = outcome.content;
  const metadata: Record<string, unknown> = { ...(outcome.metadata ?? {}) };

  // 第一步脱敏，必须先于截断：截断只丢尾部，密钥完全可能出现在保留下来的头段里，
  // 先打码再截断才能保证留下的内容不含明文 secret。
  const redaction = redactSecrets(content);
  if (redaction.redacted) {
    content = redaction.text;
    metadata.redacted = true;
  }

  // 第二步截断：按 UTF-8 字节计量（与 shell 脏腑的流级截断同单位），对整条
  // outcome 正文统一施加 64KB 边界，不限于 bash 工具。
  const originalBytes = Buffer.byteLength(content, "utf8");
  if (originalBytes > maxBytes) {
    // 按字节切头段：多字节字符可能被切到一半，Buffer.toString 会把残片顶替成
    // U+FFFD；切掉边界处恰好一个替换符，避免截断伪影混进工具正文。
    const decodedHead = Buffer.from(content, "utf8").subarray(0, maxBytes).toString("utf8");
    const head = decodedHead.endsWith("�") ? decodedHead.slice(0, -1) : decodedHead;
    // 标记词汇对齐 shell 脏腑的 "...[输出超过 N 字节，已截断]"，另附原始字节数，
    // 模型据此知道结果不完整、需要时可换更窄的读取方式而不是把残缺当全文。
    content = `${head}\n...[输出超过 ${maxBytes} 字节，已截断；原始正文共 ${originalBytes} 字节]`;
    metadata.truncated = true;
    metadata.originalBytes = originalBytes;
  }

  return { ...outcome, content, metadata };
}

export function createSafetyNeedle(options: SafetyNeedleOptions = {}): NeedleHandler {
  const maxBytes = options.maxBytes ?? MAX_BASH_OUTPUT_BYTES;

  return async (rawQi, next) => {
    const qi = rawQi as unknown as ToolTurnQi;
    const outcome = qi.toolExecution.outcome;

    // 无 outcome（理论上只会是装配被破坏的场景）：不替代 record 段的 loud fail，
    // 原样放行让既有错误路径发声，安全针不改变错误语义。
    if (outcome) {
      qi.toolExecution.outcome = sanitize(outcome, maxBytes);
    }
    await next();
  };
}

/**
 * β4 命名原语：把默认参数的安全针暴露给装配画布素材目录。
 * 纯增量导出，不改变插件 setup 里既有的内联注册；suggest 指向它的设计挂点，
 * 用户也可经 bindings 把同一处理逻辑接到别的穴道。
 */
export const safetyNeedlePrimitive = {
  __warpcodePrimitive: "needle" as const,
  title: "工具安全地板（脱敏 + 截断）",
  description: "工具 outcome 先脱敏后按 64KB 截断，铺统一安全地板",
  kind: "wrap" as const,
  suggest: { meridian: "tool", point: "after:guardedExecute" },
  handler: createSafetyNeedle(),
};

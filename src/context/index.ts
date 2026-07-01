import { estimateTokens } from "./token-estimate.js";
import { trimOldMessages } from "./trimmer.js";
import type { LlmMessage } from "../llm/provider.js";

/**
 * prepareForInference 的输入参数
 *
 * 这个接口设计目标：调用方（主循环）只需要提供"当前状态"，不需要理解具体的
 * 裁剪策略、阈值算法等实现细节。所有决策由 Context Manager 内部完成。
 */
export interface PrepareForInferenceOptions {
  /**
   * 当前完整的消息数组（包括 system prompt、历史对话、当前轮的工具结果等）。
   *
   * 这是"想要发给模型的"上下文——但 Context Manager 会根据 token 数判断是否需要裁剪。
   * 调用方传入原始数组，Context Manager 返回的可能是同一个（未裁剪）或裁剪后的新数组。
   */
  messages: LlmMessage[];

  /**
   * 当前使用的模型名称。
   *
   * 目前只用于日志和调试展示，不参与阈值计算（contextWindowSize 已经在外面查好了）。
   * 未来可能用于"针对不同模型使用不同压缩策略"。
   */
  model: string;

  /**
   * 模型的 context window 大小（tokens）。
   *
   * 由调用方通过 provider.getContextWindowSize(model) 提前查好后传入。
   * Context Manager 不直接依赖 provider，保持职责单一——它只做上下文管理，
   * 不关心怎么查模型的能力。
   */
  contextWindowSize: number;

  /**
   * 预留给模型输出的 token 数（默认 20,000）。
   *
   * 为什么要预留：LLM 生成回复也要占 context window。如果上下文塞得太满，
   * 模型没有足够空间生成回复，可能被强制截断（max_tokens 限制）。
   *
   * 参考 Claude Code 官方数据：p99.99 的 compact summary 输出是 17,387 tokens，
   * 所以取 20,000 作为安全上限。写代码 / 长回复场景可以调大，短回复场景可以调小。
   */
  reserveForOutput?: number;

  /**
   * 保留最近多少轮 API round（默认 10）。
   *
   * 触发裁剪时，前面的历史消息会被丢弃，但最近 N 轮完整保留——保护正在进行的推理链。
   * 一个 API round 可能包含多个 tool_call + tool_result，整体作为一个单位保留或丢弃。
   *
   * 调这个值的权衡：
   * - 太小（< 5）：模型容易忘记刚才的推理过程
   * - 太大（> 20）：裁剪效果差，很快又会触发下一次裁剪
   */
  keepRecentRounds?: number;
}

/**
 * prepareForInference 的输出结果
 *
 * 除了返回处理后的 messages，还携带元信息（是否裁剪、token 数变化等），
 * 方便调用方做日志展示 / 用户提示 / 调试统计。
 */
export interface PrepareForInferenceResult {
  /** 处理后的消息数组，可以直接发给模型 */
  messages: LlmMessage[];

  /** 本次调用是否发生了裁剪（用于触发用户提示、日志记录） */
  wasTrimmed: boolean;

  /** 处理后的 token 数（估算值） */
  tokenCount: number;

  /** 处理前的 token 数（估算值），可用于展示"从 X tokens 裁剪到 Y tokens" */
  tokenCountBeforeTrim: number;

  /** 被裁剪掉的消息数（原始 messages 长度 - 处理后 messages 长度） */
  messagesTrimmed: number;

  /**
   * 本次使用的策略：
   * - "none": 未触发裁剪，直接返回原始消息
   * - "trim": 触发了消息裁剪
   * - "summary"（后续加）: 触发了摘要生成
   */
  strategy: "none" | "trim";
}

/**
 * Context Manager 主入口
 *
 * 每次调用模型前调用，保证上下文在安全范围内。
 *
 * 处理流程：
 * 1. 估算当前消息的总 token 数
 * 2. 根据 context window 大小和输出预留空间，计算安全阈值
 * 3. 如果超过警戒阈值，裁剪早期历史
 * 4. （后续）如果超过危险阈值，生成摘要压缩
 *
 * 为什么要在调用模型前处理：
 * - 保证每次请求的上下文都不会超限
 * - 裁剪逻辑集中在一个地方，不会分散在各处
 * - 可以统一记录裁剪日志，方便调试
 */
export function prepareForInference(
  options: PrepareForInferenceOptions,
): PrepareForInferenceResult {
  const {
    messages,
    contextWindowSize,
    reserveForOutput = 20_000,
    keepRecentRounds = 10,
  } = options;

  // ─── 第一步：测量当前状态 ─────────────────────────────────────────
  // 估算当前 messages 总共占多少 token。
  // 注意：这是"估算值"（字符数 / 3 × 1.15），不是真实值——真实值只有调用完
  // 模型 API 后从 usage 字段才能知道。我们宁可估多不估少，保证判断偏保守。
  const tokenCountBeforeTrim = estimateTokens(messages);

  // 计算"有效上限"：从模型的 context window 里减去输出预留空间。
  // 例：Claude 3.5 Sonnet 200K，预留 20K 给输出 → 输入最多用 180K。
  //
  // 为什么要减去输出预留：
  // LLM 的 context window 是"输入 + 输出"共享的空间。如果输入占满了 200K，
  // 模型没有空间生成回复，会返回空响应或被强制截断。
  // 所以真正能给"上下文"用的空间 = 总空间 - 预留输出空间。
  const effectiveMax = contextWindowSize - reserveForOutput;

  // 三层阈值（Claude Code 方式：绝对 buffer）
  // - 安全区：tokenCount <= effectiveMax - 20_000 → 不处理
  // - 警戒区：effectiveMax - 20_000 < tokenCount <= effectiveMax - 13_000 → trim
  // - 危险区：tokenCount > effectiveMax - 13_000 → summary
  //
  // ⚠️ v0.8 状态：只实现了警戒区（trim），危险区（summary）留到 v0.9+
  //   目前 tokenCount 超过警戒线就统一走 trim，
  //   继续超过危险区时只能靠"裁剪后仍超限"的 console.warn 兜底。
  //   Summary 涉及调用 LLM 生成摘要 + boundary marker 机制 + 状态恢复，
  //   属于"重型武器"，等 v0.9 有真实需求时再做。
  //
  // ⚠️ 这里的 20_000 和上面 reserveForOutput 的 20_000 数值相同，但含义不同：
  //   - reserveForOutput 是"预留给输出的空间"（模型生成回复要用）
  //   - 这里的 20_000 是"预警缓冲区"（防止本轮 tool 循环把输入撑到 effectiveMax）
  // 两者恰好都是 20K 是巧合，不是设计约束。未来如果要独立调整，可以分别参数化。
  const WARNING_THRESHOLD = effectiveMax - 20_000;

  // ─── 第二步：初始化"处理结果"，默认不裁剪 ─────────────────────────
  // 用三个变量记录本次调用的状态：
  // - currentMessages: 最终返回给调用方的消息数组
  // - wasTrimmed: 是否发生了裁剪（调用方据此决定是否给用户提示 / 写日志）
  // - strategy: 用了哪种策略（none / trim / 后续加 summary）
  //
  // 默认值都表示"什么都没做"：如果 token 数在安全区，直接原样返回。
  let currentMessages = messages;
  let wasTrimmed = false;
  let strategy: "none" | "trim" = "none";

  // ─── 第三步：如果超过警戒阈值，触发裁剪 ─────────────────────────────
  // 只有在 token 数超过 WARNING_THRESHOLD 时才动手，避免不必要的裁剪开销。
  // 这也是"渐进式"设计：小任务永远不会触发裁剪，只有长任务才付出代价。
  if (tokenCountBeforeTrim > WARNING_THRESHOLD) {
    // 调用 trimmer 裁剪早期历史，按 API round 为单位丢弃最老的组
    // 保留 System Prompt + 最近 keepRecentRounds 个 API round
    const trimmed = trimOldMessages(messages, { keepRecentRounds });

    // 保守判断：只有真的裁掉东西了，才标记为"已裁剪"
    //
    // 为什么要做这个判断？
    // trimmer 可能因为消息数量本来就少（如恢复的短会话）而返回原始数组。
    // 如果盲目标记 wasTrimmed=true，调用方会误以为发生了裁剪，触发不必要的
    // 用户提示 / 日志记录。所以这里用"长度是否减少"做真实变化的判断。
    if (trimmed.length < messages.length) {
      currentMessages = trimmed;
      wasTrimmed = true;
      strategy = "trim";
    }

    // 边界检查：裁剪后仍然超过 effectiveMax 怎么办？
    //
    // 这种情况可能发生在：
    // 1. 最近 N 轮本身就巨大（如某个 tool_result 返回了几十 K 的大文件）
    // 2. System Prompt 太长（复杂 agent 的 skill 描述占了大头）
    // 3. 单条用户消息就爆了（用户粘贴了整个大文件让分析）
    //
    // v0.8 第一版不主动解决（不做激进裁剪 / 不生成 summary），
    // 但至少要警告用户，让 ta 知道发生了什么、该调什么参数。
    // API 后续报 context_length_exceeded 时，用户能对上号。
    const tokenCountAfterTrim = estimateTokens(currentMessages);
    if (tokenCountAfterTrim > effectiveMax) {
      console.warn(
        `[context] ⚠️ 裁剪后上下文仍然超限：${tokenCountAfterTrim} > ${effectiveMax} tokens。\n` +
          `  可能原因：单条消息过大 / System Prompt 过长 / keepRecentRounds 过多。\n` +
          `  建议：\n` +
          `    - 减小 keepRecentRounds（当前 ${keepRecentRounds}）\n` +
          `    - 精简 System Prompt\n` +
          `    - 避免让 agent 一次性处理超大文件\n` +
          `  后续如果 API 报 context_length_exceeded，就是这个原因。`,
      );
    }
  }

  // ─── 第四步：返回处理结果 ────────────────────────────────────────
  // 除了处理后的 messages，还返回一堆元信息，方便调用方做日志和用户提示。
  // tokenCount 是"处理后"的估算值，可以和 tokenCountBeforeTrim 对比看裁剪效果。

  return {
    messages: currentMessages,
    wasTrimmed,
    tokenCount: estimateTokens(currentMessages),
    tokenCountBeforeTrim,
    messagesTrimmed: messages.length - currentMessages.length,
    strategy,
  };
}

// 重新导出，方便外部使用
export { estimateTokens } from "./token-estimate.js";
export { trimOldMessages, compressToolResult } from "./trimmer.js";
export { groupMessagesByApiRound } from "./group-by-api-round.js";
export { getContextWindowSize } from "../llm/context-window.js";

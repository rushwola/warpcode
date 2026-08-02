/**
 * 已知模型的 context window 大小（tokens）
 * 用于 Context Manager 的阈值判断
 */
const KNOWN_CONTEXT_WINDOWS: Record<string, number> = {
  // Claude 系列
  "claude-3-5-sonnet-20240620": 200_000,
  "claude-3-opus-20240229": 200_000,
  "claude-3-sonnet-20240229": 200_000,
  "claude-3-haiku-20240307": 200_000,

  // GPT 系列
  "gpt-4o": 128_000,
  "gpt-4o-mini": 128_000,
  "gpt-4-turbo": 128_000,

  // 国内模型
  "deepseek-chat": 128_000,
  "qwen-plus": 128_000,
  "deepseek-v4-flash": 1_000_000,
  "deepseek-v4-pro": 1_000_000,
};

const DEFAULT_CONTEXT_WINDOW = 128_000;

/**
 * 获取模型的 context window 大小
 *
 * 匹配策略（宽松匹配，防止大小写笔误）：
 * 1. 用户通过环境变量覆盖 → 直接返回
 * 2. 精确匹配（转小写后）→ 返回对应大小
 * 3. 模糊匹配（转小写后 includes）→ 返回第一个匹配的大小
 * 4. 兜底：返回默认值，并打印警告让用户知道
 *
 * 注意：这里做的规范化只用于查表，传给 provider 的 model 参数应保持原样，
 * 因为部分 API 对模型 ID 大小写敏感。
 *
 * @param model 模型名称
 * @param envOverride 用户通过环境变量强制覆盖的值（可选）
 * @returns context window 大小（tokens）
 */
export function getContextWindowSize(
  model: string,
  envOverride?: number,
): number {
  if (envOverride) {
    return envOverride;
  }

  // 规范化模型名：转小写，方便大小写不敏感匹配
  // 兼容用户配置 "DeepSeek-Chat" / "DEEPSEEK-CHAT" 等大小写变体
  const normalized = model.toLowerCase();

  // 精确匹配
  if (KNOWN_CONTEXT_WINDOWS[normalized]) {
    return KNOWN_CONTEXT_WINDOWS[normalized];
  }

  // 模糊匹配（如 "anthropic/claude-3-5-sonnet-20240620" 匹配 "claude-3-5-sonnet-20240620"）
  for (const [name, size] of Object.entries(KNOWN_CONTEXT_WINDOWS)) {
    if (normalized.includes(name)) {
      return size;
    }
  }

  // 兜底：返回默认值，并警告用户
  // 未知模型静默用默认值容易导致 Context Manager 判断失误
  // （比如实际是 200K 却按 128K 算 → 白白损失 72K 空间）
  console.warn(
    `[context-window] 模型 "${model}" 未在已知列表中，使用默认值 ${DEFAULT_CONTEXT_WINDOW} tokens。` +
    ` 如果实际大小不是这个值，请设置 AGENT_LOOM_CONTEXT_WINDOW 环境变量。`,
  );
  return DEFAULT_CONTEXT_WINDOW;
}

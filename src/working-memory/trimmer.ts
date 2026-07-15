import { groupMessagesByApiRound } from "./group-by-api-round.js";
import type { LlmMessage } from "../llm/provider.js";

/**
 * 裁剪早期历史消息，保留最近 N 轮完整对话
 *
 * 裁剪规则：
 * 1. System Prompt 永远保留
 * 2. 保留最近 keepRecentRounds 个 API round 的完整内容
 * 3. 整个 round 一起裁剪，不把同一个推理链拆开
 *
 * 返回：裁剪后的消息数组
 */
export function trimOldMessages(
  messages: LlmMessage[],
  options: { keepRecentRounds: number },
): LlmMessage[] {
  const groups = groupMessagesByApiRound(messages);

  // System Prompt + 最近 keepRecentRounds 轮
  const keepCount = 1 + options.keepRecentRounds;

  if (groups.length <= keepCount) {
    return messages; // 不需要裁剪
  }

  // 裁剪：保留 System Prompt + 最后 keepRecentRounds 组
  const keptGroups = [groups[0], ...groups.slice(-options.keepRecentRounds)];

  return keptGroups.flat();
}

// ─── 工具结果压缩 ─────────────────────────────────────────────────────

export interface CompressToolResultOptions {
  maxLines?: number; // 最大行数（默认 200）
  keepHead?: number; // 保留头部行数（默认 100）
  keepTail?: number; // 保留尾部行数（默认 100）
}

export interface CompressToolResultResult {
  content: string;
  wasCompressed: boolean;
  originalLineCount: number;
  compressedLineCount: number;
}

/**
 * 压缩工具结果（回灌前调用）
 *
 * ⚠️ v0.8 状态：**代码已实现，但暂未接入主循环**（run-agent.ts 中未调用）
 *
 * 为什么现在不接入：
 * - 工具层已有硬截断（read_file 100KB、bash 128KB、grep 500 行），单次输出不会过大
 * - 只有"多个大工具连续调用"才会累积成问题，当前使用场景很少见
 * - 接入需要设计"什么时候压缩、压缩多少"的策略，需要真实使用数据支撑
 *
 * 什么时候会启用：
 * - v0.9+ 遇到"多工具循环导致上下文快速膨胀"的真实场景时
 * - 或者用户主动配置了激进的 Context Manager 策略
 *
 * ─── 压缩策略 ───
 * - 行数 <= maxLines：不压缩，直接返回
 * - 行数 > maxLines：保留前 keepHead 行 + 省略标记 + 最后 keepTail 行
 *
 * ─── 为什么设计为"回灌前压缩"而不是"超限后裁剪" ───
 * - 工具输出是上下文膨胀的最大污染源
 * - 先压缩再回灌，从源头控制上下文大小
 * - 如果等超限了再回头裁，可能已经把推理链裁断了
 */
export function compressToolResult(
  content: string,
  options: CompressToolResultOptions = {},
): CompressToolResultResult {
  const maxLines = options.maxLines ?? 200;
  const keepHead = options.keepHead ?? 100;
  const keepTail = options.keepTail ?? 100;

  const lines = content.split("\n");
  const originalLineCount = lines.length;

  if (originalLineCount <= maxLines) {
    return {
      content,
      wasCompressed: false,
      originalLineCount,
      compressedLineCount: originalLineCount,
    };
  }

  // 压缩：保留头 + 省略标记 + 保留尾
  const head = lines.slice(0, keepHead);
  const tail = lines.slice(-keepTail);
  const compressed = [
    ...head,
    `\n... [中间省略了 ${originalLineCount - keepHead - keepTail} 行]\n`,
    ...tail,
  ];

  return {
    content: compressed.join("\n"),
    wasCompressed: true,
    originalLineCount,
    compressedLineCount: compressed.length,
  };
}

/**
 * 启发式指令冲突检测。
 *
 * 不做 NLP 语义理解——不可能 100% 检测矛盾，也不应该假装能。只对常见的
 * "二元选择类"约定做关键词正则匹配，发现疑似冲突时返回给调用方，由 REPL
 * 在启动 banner 中以 warn 形式展示给用户。
 *
 * 设计原则：
 * - Warn 不 block：疑似冲突只是提醒，不阻止加载，最终行为遵循"后面的为准"
 * - 保守匹配：宁可漏报（false negative）不要误报（false positive）
 * - 小而精：模式列表保持在 10 条以内，不膨胀
 * - 跨 scope 才检测：同一文件内的矛盾（用户自己写错了）不检测
 */

import type { DetectedConflict, LoadedInstruction } from "./types.js";

/**
 * 常见二元选择类约定的检测规则。
 *
 * 每条规则包含一组互斥模式（patterns）和一个人类可读的标签（label）。
 * patterns 中的每个正则匹配一种选项；如果同一条规则在两个及以上不同 scope
 * 命中了不同的 pattern，就产生一个疑似冲突。
 *
 * 正则设计注意事项：
 * - 使用 \b 单词边界防止子串误匹配（如 "vitest" 中的 "test" 不应匹配测试框架规则）
 * - /i 标志忽略大小写
 * - 中英文关键词都覆盖
 */
const BINARY_RULES: Array<{
  patterns: RegExp[];
  label: string;
}> = [
  {
    label: "包管理器",
    patterns: [/\bnpm\b/i, /\bpnpm\b/i, /\byarn\b/i, /\bbun\b/i],
  },
  {
    label: "测试框架",
    patterns: [/\bvitest\b/i, /\bjest\b/i, /\bmocha\b/i, /\bava\b/i],
  },
  {
    label: "语言偏好",
    patterns: [/(中文|Chinese)/i, /(英文|English)/i],
  },
  {
    label: "模块系统",
    patterns: [/\besm\b/i, /\bcommonjs\b/i, /\bcjs\b/i],
  },
  {
    label: "分号风格",
    patterns: [/(semicolon|分号)/i, /(no[-\s]?semicolon|不加分号|无分号)/i],
  },
  {
    label: "引号风格",
    patterns: [/(single[-\s]?quote|单引号)/i, /(double[-\s]?quote|双引号)/i],
  },
  {
    label: "语言",
    patterns: [/\bTypeScript\b/i, /\bJavaScript\b/i],
  },
];

/**
 * 检测指令文件间的疑似冲突。
 *
 * 算法：
 * 1. 对每条 BINARY_RULE，遍历所有指令文件
 * 2. 同一 scope 内只记录第一次命中的 pattern（避免同文件多次提及造成误报）
 * 3. 如果一条 rule 在两个及以上不同 scope 命中了不同的 pattern → 产生 DetectedConflict
 *
 * 同一 scope 内命中多个 pattern（同一个 AGENTS.md 里既提 npm 又提 pnpm）不检测——
 * 那是用户自己写的问题，harness 不做文件内语义分析。
 */
export function detectConflicts(
  instructions: LoadedInstruction[],
): DetectedConflict[] {
  const conflicts: DetectedConflict[] = [];

  for (const rule of BINARY_RULES) {
    // key: scope 标识，value: 命中的 pattern 索引
    // 同一 scope 只记录第一次命中
    const hitsByScope = new Map<string, { patternIndex: number; path: string }>();

    for (const inst of instructions) {
      // 如果这个 scope 已经有命中，跳过（同 scope 不检测内部矛盾）
      if (hitsByScope.has(inst.scope)) continue;

      // 在文件内容中查找第一个匹配的 pattern
      for (let i = 0; i < rule.patterns.length; i++) {
        if (rule.patterns[i].test(inst.content)) {
          hitsByScope.set(inst.scope, { patternIndex: i, path: inst.path });
          break;
        }
      }
    }

    // 检查是否有多个 scope 命中了不同的 pattern
    const patternIndexes = new Set<number>();
    const occurrences: DetectedConflict["occurrences"] = [];
    for (const [scope, hit] of hitsByScope) {
      patternIndexes.add(hit.patternIndex);
      // 提取人类可读的 match 文本（从正则 source 简化而来——这里用 pattern 的关键词表示）
      const matchText = extractMatchText(rule.patterns[hit.patternIndex]);
      occurrences.push({
        scope: scope as LoadedInstruction["scope"],
        match: matchText,
        path: hit.path,
      });
    }

    // 有两个及以上不同的 pattern 被命中 → 疑似冲突
    if (patternIndexes.size >= 2) {
      conflicts.push({
        label: rule.label,
        occurrences,
      });
    }
  }

  return conflicts;
}

/**
 * 从正则中提取人类可读的匹配关键词。
 *
 * 用于冲突警告中的展示文本，如 global 提到 "npm"，project 提到 "pnpm"。
 * 这是一个简化实现：从正则 source 中去掉 \b、标志位等，提取核心关键词。
 */
function extractMatchText(regex: RegExp): string {
  const source = regex.source;
  // 去掉 \b 单词边界
  let text = source.replace(/\\b/g, "");
  // 处理中文/英文选项的捕获组
  text = text.replace(/\[([^\]]+)\]/g, "$1");
  // 去掉括号分组
  text = text.replace(/[()]/g, "");
  // 去掉 i 标志相关的多余字符
  text = text.replace(/\|/g, "/");
  return text.trim() || regex.source;
}

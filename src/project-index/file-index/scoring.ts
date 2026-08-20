/**
 * fzf/nucleo 风格的模糊打分（纯函数，无状态）。
 *
 * 打分流程分两层：
 *  1. 贪心 indexOf 扫描：按 needle 顺序在 haystack 里找最早出现的位置，同时累计
 *     consecutive bonus（相邻命中）和 gap penalty（命中之间的间隔）。indexOf 在
 *     V8/JSC 里有 SIMD 加速，比逐字符 charCodeAt 快得多。
 *  2. 边界/camelCase 加分：看每个命中位置前一个字符——路径分隔符/点/连字符等边界、
 *     或小写转大写的驼峰边界，给额外加分。
 *
 * 这些常量是经验值（移植自 nucleo/fzf-v2），改动会影响排序手感，测试里用快照锁定。
 */

/** 每个命中字符的基础分。 */
export const SCORE_MATCH = 16;
/** 命中在路径边界（/ - _ . 空格 等）后的加分。 */
export const BONUS_BOUNDARY = 8;
/** 命中在驼峰大小写切换处（小写→大写）的加分。 */
export const BONUS_CAMEL = 6;
/** 相邻命中（gap=0）的连续加分。 */
export const BONUS_CONSECUTIVE = 4;
/** needle 第一个字符命中字符串开头的加分。 */
export const BONUS_FIRST_CHAR = 8;
/** 命中之间出现间隔时的起始惩罚。 */
export const PENALTY_GAP_START = 3;
/** 间隔每多一个字符的追加惩罚。 */
export const PENALTY_GAP_EXTENSION = 1;
/** query 最长参与匹配的字符数（超出截断），控制单次打分成本。 */
export const MAX_QUERY_LEN = 64;

/** 一次打分的结果。 */
export type ScoreResult = {
  /** 最终分数（越大越好）。 */
  score: number;
  /** 命中字符在原路径中的下标数组（用于高亮）。 */
  positions: number[];
};

/**
 * 对单个 (needle, haystack) 计算模糊分数。
 *
 * @param needle 已按 smart-case 归一化后的小写（或大小写敏感时的原样）query。
 * @param haystackForMatch 用于查找匹配位置的字符串（大小写不敏感时是 lowerPath）。
 * @param originalPath 用于边界/驼峰判断与 basename 加权的原始大小写路径。
 */
export function scoreFuzzy(
  needle: string,
  haystackForMatch: string,
  originalPath: string,
): ScoreResult | null {
  const nLen = Math.min(needle.length, MAX_QUERY_LEN);
  const positions = new Array<number>(nLen);
  let consecBonus = 0;
  let gapPenalty = 0;

  // 第一个字符先定位；之后每个字符在前一个位置之后找。贪心取最早位置，
  // 这与逐字符打分器找到的位置一致，因此无需二次扫描。
  let pos = haystackForMatch.indexOf(needle.charAt(0));
  if (pos === -1) return null;
  positions[0] = pos;
  let prev = pos;

  for (let j = 1; j < nLen; j++) {
    pos = haystackForMatch.indexOf(needle.charAt(j), prev + 1);
    if (pos === -1) return null;
    positions[j] = pos;
    const gap = pos - prev - 1;
    if (gap === 0) {
      consecBonus += BONUS_CONSECUTIVE;
    } else {
      gapPenalty += PENALTY_GAP_START + gap * PENALTY_GAP_EXTENSION;
    }
    prev = pos;
  }

  let score = nLen * SCORE_MATCH + consecBonus - gapPenalty;
  score += bonusAt(originalPath, positions[0] as number, true);
  for (let j = 1; j < nLen; j++) {
    score += bonusAt(originalPath, positions[j] as number, false);
  }

  // 短路径轻微加分：路径越长，命中相对越不显著。32 是经验中点。
  const hLen = haystackForMatch.length;
  score += Math.max(0, 32 - (hLen >> 2));

  return { score, positions };
}

/**
 * 对 basename（路径最后一段）命中给予额外权重。
 *
 * 用户找文件时几乎总是想匹配文件名而不是目录前缀，因此 basename 部分的分数被放大。
 * 做法：算出最后一个路径分隔符位置，对落在 basename 内的命中字符补一笔 bonus。
 * 目录条目（以 / 结尾）没有 basename，不享受此加权。
 */
export function applyBasenameWeight(result: ScoreResult, originalPath: string): number {
  if (originalPath.endsWith("/")) return result.score;
  const sep = Math.max(originalPath.lastIndexOf("/"), originalPath.lastIndexOf("\\"));
  const basenameStart = sep + 1;
  let bonus = 0;
  for (const p of result.positions) {
    if (p >= basenameStart) bonus += BONUS_BOUNDARY;
  }
  // ×1.5 的语义：basename 命中总收益比同等目录命中高 50%。用整数运算避免浮点抖动。
  return result.score + bonus;
}

/**
 * 测试文件降权：让非测试文件在同等匹配度时排得稍靠前。
 *
 * 直接把分数乘以 0.95（用整数近似），而不是改变排序键，保持 TopK 逻辑简单。
 */
export function applyTestPenalty(score: number, originalPath: string): number {
  if (originalPath.includes("test") || originalPath.includes("__tests__") || originalPath.includes("spec")) {
    return Math.floor(score * 0.95);
  }
  return score;
}

/** 计算某个命中位置的边界/驼峰加分；`first` 控制是否给"字符串开头"加分。 */
function bonusAt(path: string, pos: number, first: boolean): number {
  if (pos === 0) return first ? BONUS_FIRST_CHAR : 0;
  const prevCh = path.charCodeAt(pos - 1);
  if (isBoundary(prevCh)) return BONUS_BOUNDARY;
  if (isLower(prevCh) && isUpper(path.charCodeAt(pos))) return BONUS_CAMEL;
  return 0;
}

function isBoundary(code: number): boolean {
  return (
    code === 47 || // /
    code === 92 || // \
    code === 45 || // -
    code === 95 || // _
    code === 46 || // .
    code === 32 // space
  );
}

function isLower(code: number): boolean {
  return code >= 97 && code <= 122;
}

function isUpper(code: number): boolean {
  return code >= 65 && code <= 90;
}

/**
 * 计算 needle 的 a-z 位图与字符数组，供索引层做 O(1) 预检。
 *
 * 如果 needle 含非 a-z 字符（数字、符号、大写），对应位不参与位图预检（预检只
 * 能做"必须包含的小写字母"的快速拒绝，不能误杀）。
 */
export function buildNeedleMeta(query: string, caseSensitive: boolean): {
  needle: string;
  chars: string[];
  bitmap: number;
} {
  const needle = caseSensitive ? query : query.toLowerCase();
  const nLen = Math.min(needle.length, MAX_QUERY_LEN);
  const chars = new Array<string>(nLen);
  let bitmap = 0;
  for (let j = 0; j < nLen; j++) {
    const ch = needle.charAt(j);
    chars[j] = ch;
    const cc = ch.charCodeAt(0);
    if (cc >= 97 && cc <= 122) bitmap |= 1 << (cc - 97);
  }
  return { needle: needle.slice(0, nLen), chars, bitmap };
}

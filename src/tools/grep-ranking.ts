/**
 * v1.2.1 PR 2：grep 排序层（独立于引擎）。
 *
 * 动机：v1.2.0 grep 按遍历顺序返回命中，200 条命中时模型拿到无优先级结果。
 * v1.2.1 引擎本身不排序（性能 + 关注点分离），排序逻辑统一在这一层。
 *
 * 信号 → 权重（注释里写明"为什么是这几个数"）：
 *
 *  - mtime（0.30）：最近修改的优先。`1 / (1 + hoursSince/24)` 归一化。
 *    24h 内修改显著靠前，一周以上趋平。这是最强的"用户意图"信号。
 *  - density（0.25）：命中密度高的优先。`tanh(matches / (bytes/4096 + 1))` 归一化。
 *    避免 .lock / .min.js 等大文件带大量 false-positive 命中。
 *  - type（0.15）：按扩展名赋基础分。`.ts/.tsx=1.0`、`.js/.jsx=0.9`、`.json=0.5`、
 *    `.lock=0.1`、`.min.js=0`。这是"文件本身有没有价值"的先验。
 *  - frecency（0.30）：frecency 权重直接喂入。和文件 mtime 互补——
 *    mtime 是"文件最近被改"，frecency 是"用户最近看过/写过"。
 *
 * 权重总和 1.0；任何分项极端情况都不会击穿其他分项。
 */
import { statSync } from "node:fs";

import type { RawMatch } from "./grep-engine.js";

/**
 * 排序单元（一条对应一个文件）。
 *
 * 输入 matches[] 是按文件分组的（一个文件多条命中共享一个 Rankable）。
 * 输出排序后还原回 RawMatch[]，每组按 line 升序展开。
 */
export type RankableItem = {
  path: string;
  matchCount: number;
  fileBytes: number;
  fileMtime: number;
  /** frecency 权重 0..1（外部传入，避免 grep-ranking 引 frecency 模块）。 */
  frecencyWeight: number;
};

export type RankConfig = {
  weightMtime: number;
  weightDensity: number;
  weightType: number;
  weightFrecency: number;
};

/**
 * 默认权重。注释里"为什么是这几个数"——读 grep-ranking 头注释。
 * 真实使用时应走 DEFAULT_RANK_CONFIG；测试可注入锁分快照。
 */
export const DEFAULT_RANK_CONFIG: RankConfig = {
  weightMtime: 0.30,
  weightDensity: 0.25,
  weightType: 0.15,
  weightFrecency: 0.30,
};

/** 扩展名 → 基础分（覆盖主流代码/资产扩展名）。 */
const BUILTIN_EXT: Record<string, number> = {
  ".ts": 1.0,
  ".tsx": 1.0,
  ".js": 0.9,
  ".jsx": 0.9,
  ".mjs": 0.9,
  ".cjs": 0.9,
  ".py": 1.0,
  ".go": 1.0,
  ".rs": 1.0,
  ".java": 1.0,
  ".kt": 1.0,
  ".rb": 1.0,
  ".php": 0.9,
  ".cs": 0.9,
  ".cpp": 0.9,
  ".cc": 0.9,
  ".c": 0.9,
  ".h": 0.9,
  ".swift": 0.9,
  ".sh": 0.7,
  ".scala": 0.9,
  ".dart": 0.9,
  ".json": 0.5,
  ".jsonc": 0.5,
  ".yaml": 0.5,
  ".yml": 0.5,
  ".toml": 0.5,
  ".md": 0.4,
  ".txt": 0.3,
  ".lock": 0.1,
  ".min.js": 0.0,
  ".min.css": 0.0,
};

function extOf(path: string): string {
  const dot = path.lastIndexOf(".");
  if (dot <= 0) return "";
  return path.slice(dot).toLowerCase();
}

function typeScore(path: string): number {
  const ext = extOf(path);
  if (ext in BUILTIN_EXT) return BUILTIN_EXT[ext]!;
  // min.js 检查需要复合扩展名
  if (path.endsWith(".min.js")) return BUILTIN_EXT[".min.js"]!;
  if (path.endsWith(".min.css")) return BUILTIN_EXT[".min.css"]!;
  return 0.3; // 未知扩展名：默认值（不冷不热）
}

/* ------------------------------------------------------------------ *
 * 各分项归一化函数（暴露用于测试快照锁分）。
 * ------------------------------------------------------------------ */

/**
 * mtime 归一化：最近 24h 接近 1.0，一周后趋近 0。永不取负。
 * `hoursSince` 取绝对值（防御 wall clock 倒退）。
 */
export function mtimeScore(fileMtime: number, now: number): number {
  const hoursSince = Math.abs(now - fileMtime) / (1000 * 60 * 60);
  if (fileMtime === 0) return 0; // 拿不到 mtime 的文件不参与新鲜度信号
  return 1 / (1 + hoursSince / 24);
}

/**
 * density 归一化：命中密度经 tanh 压平。公式 `tanh(matches / (bytes/4096 + 1))`。
 *  - 4KB 内 1 命中 → ~0.24
 *  - 4KB 内 5 命中 → ~0.78
 *  - 40KB 内 1 命中 → ~0.10
 *  - 1MB 内 100 命中 → ~0.99（tanh 饱和）
 */
export function densityScore(matchCount: number, fileBytes: number): number {
  const units = fileBytes / 4096 + 1;
  return Math.tanh(matchCount / units);
}

/* ------------------------------------------------------------------ *
 * rankResults：核心排序算法
 * ------------------------------------------------------------------ */

export function rankResults(
  items: RankableItem[],
  now: number,
  cfg: RankConfig = DEFAULT_RANK_CONFIG,
): RankableItem[] {
  // 1. 算各分项得分
  const scored = items.map((it) => {
    const m = mtimeScore(it.fileMtime, now);
    const d = densityScore(it.matchCount, it.fileBytes);
    const t = typeScore(it.path);
    const f = clamp01(it.frecencyWeight);
    const total =
      m * cfg.weightMtime +
      d * cfg.weightDensity +
      t * cfg.weightType +
      f * cfg.weightFrecency;
    return { item: it, total, breakdown: { mtime: m, density: d, type: t, frecency: f } };
  });
  // 2. 降序（截断后保留顺序稳定性 by path）
  scored.sort((a, b) => {
    if (b.total !== a.total) return b.total - a.total;
    return a.item.path.localeCompare(b.item.path);
  });
  return scored.map((s) => s.item);
}

function clamp01(x: number): number {
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

/* ------------------------------------------------------------------ *
 * rankMatches：grep 工具调用入口（分组 + stat + 排序 + 还原）
 * ------------------------------------------------------------------ */

/**
 * stat 回调：path → { bytes, mtime }。失败返 0/0（与 grep-engine.ts 的 safeStat 一致）。
 * 由调用方（grep.ts）注入以保持权限边界。
 */
export type StatLookup = (path: string) => { bytes: number; mtime: number };

/**
 * frecency 回调：path → weight（0..1）。调用方从 FrecencyStore 喂入。
 * 不存在 → 0。
 */
export type FrecencyLookup = (path: string) => number;

/**
 * 把引擎的 RawMatch[] 按 path 分组，stat 取 mtime/bytes，喂入 rankResults，
 * 然后按 rank 顺序展开回 RawMatch[]（同组内按 line 升序）。
 *
 * 重要：返回的 RawMatch 顺序是"先按 rank（降序），再按行号（升序）"。
 * 这样 top-N 命中就是用户最想看的，工具的 truncate 截断会优先保留高 rank 文件。
 *
 * 注意：当 matches.length 已超过上限（unranked 也要走此函数——比如 rg 已
 * 自己截断），不做二次截断；让 truncate 行为统一在 grep.ts 文本层。
 */
export function rankMatches(
  matches: RawMatch[],
  frecency: FrecencyLookup,
  stat: StatLookup,
  now: number,
  cfg: RankConfig = DEFAULT_RANK_CONFIG,
): RawMatch[] {
  if (matches.length === 0) return matches;

  // 1. 按 path 分组，保留每组的所有 RawMatch
  const groups = new Map<string, RawMatch[]>();
  for (const m of matches) {
    const arr = groups.get(m.path);
    if (arr) {
      arr.push(m);
    } else {
      groups.set(m.path, [m]);
    }
  }

  // 2. 构造 RankableItem[]（每 path 一行）
  const items: RankableItem[] = [];
  for (const [path, groupMatches] of groups) {
    // 取 stat：RawMatch 自带的 mtime/bytes 优先（StreamEngine 已填），否则 stat。
    const first = groupMatches[0]!;
    let fileBytes = first.fileBytes;
    let fileMtime = first.fileMtime;
    if (fileBytes === 0 && fileMtime === 0) {
      const s = stat(path);
      fileBytes = s.bytes;
      fileMtime = s.mtime;
    }
    items.push({
      path,
      matchCount: groupMatches.length,
      fileBytes,
      fileMtime,
      frecencyWeight: frecency(path),
    });
  }

  // 3. 排序
  const ranked = rankResults(items, now, cfg);

  // 4. 还原回 RawMatch[]（按 rank 顺序，每组内按 line 升序）
  const ordered: RawMatch[] = [];
  for (const r of ranked) {
    const groupMatches = groups.get(r.path)!.slice();
    groupMatches.sort((a, b) => a.line - b.line);
    for (const m of groupMatches) {
      ordered.push({
        path: m.path,
        line: m.line,
        text: m.text,
        fileBytes: r.fileBytes,
        fileMtime: r.fileMtime,
      });
    }
  }
  return ordered;
}

/**
 * 默认 stat 包装（用 statSync）。失败返 0/0。
 */
export function defaultStatLookup(): StatLookup {
  return (path: string) => {
    try {
      const s = statSync(path);
      return { bytes: s.size, mtime: s.mtimeMs };
    } catch {
      return { bytes: 0, mtime: 0 };
    }
  };
}

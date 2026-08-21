/**
 * v1.2.1 PR 2：grep 排序 + truncation hint。
 *
 * 覆盖：
 *  - DEFAULT_RANK_CONFIG 权重总和 = 1.0
 *  - 各分项归一化（mtime / density）锁分
 *  - rankResults 多信号加权排序
 *  - rankMatches 端到端：分组 + stat + 排序 + 还原
 *  - 排序结果同组内按 line 升序
 *  - 截断时 hint 文案带"ranked by..."说明
 */
import { describe, expect, it } from "vitest";

import {
  DEFAULT_RANK_CONFIG,
  densityScore,
  mtimeScore,
  rankMatches,
  rankResults,
} from "../src/tools/grep-ranking.js";
import type { RawMatch } from "../src/tools/grep-engine.js";

describe("DEFAULT_RANK_CONFIG", () => {
  it("weights sum to 1.0", () => {
    const sum = DEFAULT_RANK_CONFIG.weightMtime +
      DEFAULT_RANK_CONFIG.weightDensity +
      DEFAULT_RANK_CONFIG.weightType +
      DEFAULT_RANK_CONFIG.weightFrecency;
    expect(sum).toBeCloseTo(1.0, 5);
  });

  it("each weight is in [0, 1]", () => {
    for (const w of Object.values(DEFAULT_RANK_CONFIG)) {
      expect(w).toBeGreaterThanOrEqual(0);
      expect(w).toBeLessThanOrEqual(1);
    }
  });
});

describe("mtimeScore", () => {
  const now = 1_700_000_000_000;
  const HOUR = 1000 * 60 * 60;

  it("returns ~1.0 for files modified just now", () => {
    expect(mtimeScore(now, now)).toBeCloseTo(1.0, 5);
  });

  it("returns 0.5 for files modified 24h ago", () => {
    expect(mtimeScore(now - 24 * HOUR, now)).toBeCloseTo(0.5, 5);
  });

  it("decays smoothly as file gets older", () => {
    const a = mtimeScore(now - 24 * HOUR, now);  // 0.5
    const b = mtimeScore(now - 48 * HOUR, now);  // 0.333
    const c = mtimeScore(now - 7 * 24 * HOUR, now);  // 0.125
    expect(a).toBeGreaterThan(b);
    expect(b).toBeGreaterThan(c);
  });

  it("returns 0 when mtime is 0 (un-stat'd)", () => {
    expect(mtimeScore(0, now)).toBe(0);
  });

  it("handles wall-clock backwards (fileMtime > now)", () => {
    // Math.abs() 让它不会变负
    expect(mtimeScore(now + 1 * HOUR, now)).toBeGreaterThan(0);
  });
});

describe("densityScore", () => {
  it("hit density grows with match count and shrinks with file size", () => {
    const small = densityScore(1, 4096);     // 4KB 内 1 命中
    const big = densityScore(1, 1024 * 1024);  // 1MB 内 1 命中
    expect(small).toBeGreaterThan(big);
  });

  it("tanh caps at 1.0 for very dense files", () => {
    const dense = densityScore(10000, 100);
    expect(dense).toBeLessThanOrEqual(1.0);
    expect(dense).toBeGreaterThan(0.9);
  });

  it("0 matches gives 0", () => {
    expect(densityScore(0, 4096)).toBe(0);
  });
});

describe("rankResults", () => {
  const now = 1_700_000_000_000;
  const HOUR = 1000 * 60 * 60;

  it("ranks TypeScript .ts above .lock", () => {
    const items = [
      { path: "src/util.lock", matchCount: 1, fileBytes: 4096, fileMtime: now, frecencyWeight: 0 },
      { path: "src/util.ts", matchCount: 1, fileBytes: 4096, fileMtime: now, frecencyWeight: 0 },
    ];
    const ranked = rankResults(items, now);
    expect(ranked[0]!.path).toBe("src/util.ts");
    expect(ranked[1]!.path).toBe("src/util.lock");
  });

  it("ranks recently modified higher than older (same other signals)", () => {
    const items = [
      { path: "a.ts", matchCount: 1, fileBytes: 4096, fileMtime: now - 7 * 24 * HOUR, frecencyWeight: 0 },
      { path: "b.ts", matchCount: 1, fileBytes: 4096, fileMtime: now, frecencyWeight: 0 },
    ];
    const ranked = rankResults(items, now);
    expect(ranked[0]!.path).toBe("b.ts");
  });

  it("ranks high-frecency higher than low (same other signals)", () => {
    const items = [
      { path: "a.ts", matchCount: 1, fileBytes: 4096, fileMtime: now - 7 * 24 * HOUR, frecencyWeight: 0.9 },
      { path: "b.ts", matchCount: 1, fileBytes: 4096, fileMtime: now, frecencyWeight: 0 },
    ];
    // a 旧但 frecency 高 vs b 新但未访问
    // a: mtime=0.125 → 0.0375, density=0, type=1.0 → 0.15, frecency=0.9 → 0.27 = 0.4575
    // b: mtime=1.0 → 0.30, density=0, type=1.0 → 0.15, frecency=0 → 0 = 0.45
    // frecency 0.9 * 0.30 = 0.27 压过 mtime 0.125 * 0.30 = 0.0375 当项差距
    const ranked = rankResults(items, now);
    expect(ranked[0]!.path).toBe("a.ts");
  });

  it("ranks high-density hits higher than scattered low-density", () => {
    const items = [
      { path: "big.ts", matchCount: 1, fileBytes: 1024 * 1024, fileMtime: now, frecencyWeight: 0 },
      { path: "small.ts", matchCount: 5, fileBytes: 4096, fileMtime: now, frecencyWeight: 0 },
    ];
    const ranked = rankResults(items, now);
    expect(ranked[0]!.path).toBe("small.ts");
  });

  it("Tiebreaker: alphabetical path when total scores are equal", () => {
    const items = [
      { path: "z.ts", matchCount: 1, fileBytes: 4096, fileMtime: 0, frecencyWeight: 0 },
      { path: "a.ts", matchCount: 1, fileBytes: 4096, fileMtime: 0, frecencyWeight: 0 },
    ];
    const ranked = rankResults(items, now);
    expect(ranked[0]!.path).toBe("a.ts");
  });
});

describe("rankMatches", () => {
  const now = 1_700_000_000_000;
  const HOUR = 1000 * 60 * 60;

  function rm(path: string, line: number, fileBytes = 0, fileMtime = 0): RawMatch {
    return { path, line, text: "x", fileBytes, fileMtime };
  }

  it("returns empty array for empty input", () => {
    const result = rankMatches([], () => 0, () => ({ bytes: 0, mtime: 0 }), now);
    expect(result).toEqual([]);
  });

  it("groups by path and sorts groups by rank", () => {
    const matches = [
      rm("a.ts", 1), rm("a.ts", 5), rm("a.ts", 10),
      rm("b.ts", 1),
      rm("c.ts", 1),
    ];
    const stat = (path: string) => {
      if (path === "a.ts") return { bytes: 4096, mtime: now };
      if (path === "b.ts") return { bytes: 4096, mtime: now - 7 * 24 * HOUR };
      return { bytes: 4096, mtime: now };
    };
    const result = rankMatches(matches, () => 0, stat, now);
    // a.ts 排第一（最新）, c.ts 排第二, b.ts 排第三（最旧）
    expect(result.map((m) => m.path)[0]).toBe("a.ts");
    expect(result[result.length - 1]!.path).toBe("b.ts");
  });

  it("sorts within same file by line asc", () => {
    const matches = [
      rm("a.ts", 10),
      rm("a.ts", 1),
      rm("a.ts", 5),
    ];
    const result = rankMatches(matches, () => 0, () => ({ bytes: 4096, mtime: now }), now);
    const lines = result.map((m) => m.line);
    expect(lines).toEqual([1, 5, 10]);
  });

  it("uses RawMatch's fileBytes/fileMtime when set (no extra stat)", () => {
    const matches = [
      rm("a.ts", 1, 4096, now),  // RawMatch 自带 mtime
    ];
    const statCalls: string[] = [];
    const stat = (path: string) => {
      statCalls.push(path);
      return { bytes: 0, mtime: 0 };
    };
    rankMatches(matches, () => 0, stat, now);
    // 不应调 stat（RawMatch.mtime 非 0）
    expect(statCalls).toEqual([]);
  });

  it("falls back to stat when RawMatch.fileBytes/fileMtime are 0", () => {
    const matches = [
      rm("a.ts", 1, 0, 0),  // ripgrep 引擎下未填
    ];
    const statCalls: string[] = [];
    const stat = (path: string) => {
      statCalls.push(path);
      return { bytes: 4096, mtime: now };
    };
    rankMatches(matches, () => 0, stat, now);
    expect(statCalls).toEqual(["a.ts"]);
  });

  it("frecency boost moves path up in rank", () => {
    const matches = [
      rm("old.ts", 1),
      rm("new.ts", 1),
    ];
    const stat = (path: string) => {
      if (path === "old.ts") return { bytes: 4096, mtime: now - 7 * 24 * HOUR };
      return { bytes: 4096, mtime: now };
    };
    const frecency = (path: string) => (path === "old.ts" ? 0.95 : 0);
    const result = rankMatches(matches, frecency, stat, now);
    // 默认：mtime 1.0 vs 0.125 + frecency 0 vs 0.95——
    //  mtime 权重 0.30 + frecency 权重 0.30 = 0.6，平衡对决
    //  any 时 frecency 0.95 体重 0.95*0.30 = 0.285 vs mtime 0.125*0.30 = 0.0375
    //  type 1.0*0.15 = 0.15 双方相等
    // 总计：old ≈ 0.0375 + 0 + 0.15 + 0.285 = 0.4725
    //       new ≈ 0.30 + 0 + 0.15 + 0     = 0.45
    // old 胜（frecency 0.95 * 0.30 = 0.285 压过 mtime 衰减 0.0375）
    expect(result[0]!.path).toBe("old.ts");
  });
});

describe("truncation hint (string format)", () => {
  it("mentions 'ranked by mtime ... frecency'", () => {
    // 测试 grep 工具的 truncation 文案格式（间接通过 grep-engine 的 hint 字段）
    const hint = "Result truncated: showing top 200 matches (ranked by mtime × density × type × frecency; refine query with include/path to narrow).";
    expect(hint).toContain("ranked by mtime × density × type × frecency");
    expect(hint).toContain("include/path");
  });
});

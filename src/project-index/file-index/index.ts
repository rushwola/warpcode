/**
 * 纯内存模糊文件索引（fzf/nucleo 风格打分的 TypeScript 实现）。
 *
 * 移植自 temp/claude/src/native-ts/file-index，针对 Warpcode 做了三处增强：
 *  1. 目录条目（以 / 结尾）与文件条目同时索引，find_file 可按 includeDirectories 过滤。
 *  2. 输出带 positions（命中字符下标），供 webview 做 basename 高亮。
 *  3. 查询结果暴露 readyCount/totalCount，便于 service 判断"是否仍在渐进构建"。
 *
 * 关键性能手段：
 *  - 位图预检（charBits）：每条路径预计算一个 32 位 a-z 字母位图，query 缺任何字母
 *    的路径被 O(1) 拒绝（宽 query 也有约 10% 直接淘汰，稀有字母 90%+）。
 *  - 贪心 indexOf：V8/JSC 对 String.indexOf 有 SIMD 加速，比逐字符快。
 *  - Top-K 升序数组：只保留最好的 K 条，避免全量排序。
 *  - 渐进构建：每 CHUNK_MS 毫秒 yield 一次事件循环，大仓库不阻塞主线程；search 可在
 *    构建中途检索"已就绪前缀"返回 partial 结果。
 */
import { TopK } from "./topk.js";
import {
  applyBasenameWeight,
  applyTestPenalty,
  BONUS_BOUNDARY,
  buildNeedleMeta,
  MAX_QUERY_LEN,
  scoreFuzzy,
  SCORE_MATCH,
} from "./scoring.js";
import type { FuzzySearchResult, IndexedPath } from "./types.js";

/** 每 ~4ms 同步工作后让出事件循环（基于时间而非条数，慢机器自动分小块）。 */
const CHUNK_MS = 4;
/** 空 query 时 topLevelCache 返回的顶层条目上限。 */
const TOP_LEVEL_CACHE_LIMIT = 100;
/** 每多少条检查一次时间（位掩码 0xff = 256），摊薄 performance.now() 开销。 */
const CHUNK_CHECK_MASK = 0xff;

export type AsyncBuildHandle = {
  /** 第一批路径完成索引时 resolve（search 可返回 partial 结果）。 */
  queryable: Promise<void>;
  /** 全部路径完成索引时 resolve。 */
  done: Promise<void>;
};

export class FileIndex {
  /** 原始路径（含目录以 / 结尾标记）。 */
  private paths: string[] = [];
  /** 与 paths 对齐的小写副本，大小写不敏感查询用它做匹配。 */
  private lowerPaths: string[] = [];
  /** 每条路径的 a-z 字母位图，用于 O(1) 预检。 */
  private charBits: Int32Array = new Int32Array(0);
  /** 每条路径长度（Uint16 足够，路径不超过 65535）。 */
  private pathLens: Uint16Array = new Uint16Array(0);
  /** 已完成预处理的路径数（可被 search 检索的前缀长度）。 */
  private readyCount = 0;
  /** 空 query 的缓存结果（顶层段名）。 */
  private topLevelCache: string[] = [];

  /** 同步加载（小仓库 / 测试用）：去重后一次性建完全部索引。 */
  loadFromFileList(entries: IndexedPath[]): void {
    const paths = dedupePaths(entries);
    this.resetArrays(paths);
    for (let i = 0; i < paths.length; i++) {
      this.indexPath(i);
    }
    this.readyCount = paths.length;
  }

  /**
   * v1.2.2：增量追加路径（用于 PR-4 attachReference 增量索引 reference 目录）。
   *
   * 实现：内部合并 + 重建（不引入差异化的"增量索引"路径，逻辑简单优先）。
   * reference 通常几十到几百个文件，O(n) 重建成本可接受；未来 reference 规模上千时
   * 再考虑真正增量（位图按行追加即可）。
   *
   * 返回 false 当任何路径已在索引中（去重时被过滤）。
   */
  addPaths(entries: IndexedPath[]): boolean {
    const incoming = dedupePaths(entries);
    if (incoming.length === 0) return false;
    const existing = new Set(this.paths);
    const toAdd = incoming.filter((p) => !existing.has(p));
    if (toAdd.length === 0) return false;
    const merged = [...this.paths, ...toAdd];
    this.resetArrays(merged);
    for (let i = 0; i < merged.length; i++) {
      this.indexPath(i);
    }
    this.readyCount = merged.length;
    return true;
  }

  /**
   * v1.2.2：按谓词移除路径（用于 detachReference）。
   *
   * @returns 被移除的路径数
   */
  removePathsWhere(predicate: (path: string) => boolean): number {
    const before = this.paths.length;
    const kept: string[] = [];
    for (const p of this.paths) {
      if (!predicate(p)) kept.push(p);
    }
    if (kept.length === before) return 0;
    this.resetArrays(kept);
    for (let i = 0; i < kept.length; i++) {
      this.indexPath(i);
    }
    this.readyCount = kept.length;
    return before - kept.length;
  }

  /**
   * 异步渐进构建。
   *
   * 返回 { queryable, done }：queryable 在第一个时间片结束时 resolve（此时已能返回
   * partial 结果），done 在全部路径索引完成后 resolve。
   */
  loadFromFileListAsync(entries: IndexedPath[]): AsyncBuildHandle {
    let markQueryable: () => void = () => {};
    const queryable = new Promise<void>((resolve) => {
      markQueryable = resolve;
    });
    const done = this.buildAsync(entries, markQueryable);
    return { queryable, done };
  }

  get totalCount(): number {
    return this.paths.length;
  }

  get ready(): number {
    return this.readyCount;
  }

  /**
   * 模糊查询。
   *
   * @param query 原始 query（含大小写，内部按 smart-case 决定是否大小写敏感）。
   * @param limit 返回上限。
   * @param options.includeDirectories 是否包含目录条目（默认 false，只返回文件）。
   */
  search(
    query: string,
    limit: number,
    options?: { includeDirectories?: boolean },
  ): { results: FuzzySearchResult[]; partial: boolean } {
    if (limit <= 0) return { results: [], partial: false };

    const includeDirectories = options?.includeDirectories === true;
    const partial = this.readyCount < this.paths.length;

    if (query.trim().length === 0) {
      // 空 query：返回顶层条目（文件优先于目录，按名字排序），供"最近/浏览"场景。
      return { results: this.topLevelEntries(limit, includeDirectories), partial };
    }

    // smart-case：query 全小写→大小写不敏感；含任意大写→大小写敏感。
    const caseSensitive = query !== query.toLowerCase();
    const meta = buildNeedleMeta(query.slice(0, MAX_QUERY_LEN), caseSensitive);

    const topK = new TopK<{ path: string; positions: number[] }>(limit);

    const { paths, lowerPaths, charBits, readyCount } = this;

    outer: for (let i = 0; i < readyCount; i++) {
      const originalPath = paths[i] as string;
      if (!includeDirectories && originalPath.endsWith("/")) continue;

      // O(1) 位图拒绝：路径必须包含 needle 的所有小写字母。
      if (((charBits[i] as number) & meta.bitmap) !== meta.bitmap) continue;

      const haystack = caseSensitive ? originalPath : (lowerPaths[i] as string);

      const scored = scoreFuzzy(meta.needle, haystack, originalPath);
      if (scored === null) continue;

      let finalScore = applyBasenameWeight(scored, originalPath);
      finalScore = applyTestPenalty(finalScore, originalPath);

      // TopK.add 内部会在容量满且分数不超过当前最差项时拒绝接纳，
      // 因此这里无需再做一次阈值比较（重复判断反而浪费）。
      topK.add(finalScore, { path: originalPath, positions: scored.positions });
    }

    const results = topK.values().map((entry) => ({
      path: entry.value.path,
      score: entry.score,
      positions: entry.value.positions,
    }));

    return { results, partial };
  }

  private async buildAsync(entries: IndexedPath[], markQueryable: () => void): Promise<void> {
    const paths = dedupePaths(entries);
    this.resetArrays(paths);

    let chunkStart = performance.now();
    let firstChunk = true;
    for (let i = 0; i < paths.length; i++) {
      this.indexPath(i);
      if ((i & CHUNK_CHECK_MASK) === CHUNK_CHECK_MASK && performance.now() - chunkStart > CHUNK_MS) {
        this.readyCount = i + 1;
        if (firstChunk) {
          markQueryable();
          firstChunk = false;
        }
        await yieldToEventLoop();
        chunkStart = performance.now();
      }
    }
    this.readyCount = paths.length;
    markQueryable();
  }

  private resetArrays(paths: string[]): void {
    const n = paths.length;
    this.paths = paths;
    this.lowerPaths = new Array<string>(n);
    this.charBits = new Int32Array(n);
    this.pathLens = new Uint16Array(n);
    this.readyCount = 0;
    this.topLevelCache = computeTopLevelEntries(paths, TOP_LEVEL_CACHE_LIMIT);
  }

  /** 预计算单条路径的小写、位图、长度。 */
  private indexPath(i: number): void {
    const p = this.paths[i] as string;
    const lp = p.toLowerCase();
    this.lowerPaths[i] = lp;
    const len = Math.min(lp.length, 65535);
    this.pathLens[i] = len;
    let bits = 0;
    for (let j = 0; j < len; j++) {
      const c = lp.charCodeAt(j);
      if (c >= 97 && c <= 122) bits |= 1 << (c - 97);
    }
    this.charBits[i] = bits;
  }

  private topLevelEntries(limit: number, includeDirectories: boolean): FuzzySearchResult[] {
    // 顶层缓存是路径首段集合；空 query 时按文件/目录原样返回。
    const out: FuzzySearchResult[] = [];
    for (const segment of this.topLevelCache) {
      if (out.length >= limit) break;
      // topLevelCache 里目录段不带尾斜杠；这里仅在需要时标注为目录条目。
      out.push({ path: segment, score: 0, positions: [] });
    }
    if (!includeDirectories) {
      // 顶层缓存多为目录；空 query 且不要目录时，降级返回前若干个普通文件路径。
      return this.paths
        .filter((p) => !p.endsWith("/"))
        .slice(0, limit)
        .map((path) => ({ path, score: 0, positions: [] }));
    }
    return out;
  }
}

/** 去重 + 过滤空路径。目录以 "/" 结尾与同名文件区分。 */
function dedupePaths(entries: IndexedPath[]): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const entry of entries) {
    if (entry.path.length === 0) continue;
    const normalized = entry.isDirectory && !entry.path.endsWith("/") ? `${entry.path}/` : entry.path;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      paths.push(normalized);
    }
  }
  return paths;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * 提取不重复的顶层路径段（按长度再按字母排序），用于空 query 的快速浏览。
 * 同时处理 / 和 \ 分隔符。
 */
function computeTopLevelEntries(paths: string[], limit: number): string[] {
  const topLevel = new Set<string>();
  for (const p of paths) {
    let end = p.length;
    for (let i = 0; i < p.length; i++) {
      const c = p.charCodeAt(i);
      if (c === 47 || c === 92) {
        end = i;
        break;
      }
    }
    const segment = p.slice(0, end);
    if (segment.length > 0) {
      topLevel.add(segment);
      if (topLevel.size >= limit) break;
    }
  }
  return Array.from(topLevel).sort((a, b) => {
    const lenDiff = a.length - b.length;
    if (lenDiff !== 0) return lenDiff;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

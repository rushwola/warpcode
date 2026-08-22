/**
 * ProjectIndexService：FileIndex 的长生命周期外壳。
 *
 * 职责（在纯 FileIndex 模糊匹配之上）：
 *  - 驱动 scanner 做两阶段 git 收集 + 渐进构建；
 *  - 轮询 .git/index mtime（5s），变化时重新扫描并用采样签名判断是否真要重建；
 *  - 每 30s 做一次 untracked 保底扫描（新建文件未必刷新 .git/index mtime）；
 *  - 维护 FrecencyStore，并在重建后按"仍存在的路径"合并旧 frecency；
 *  - 后台渐进 stat 文件 mtime，给最近修改的文件一个排序加权；
 *  - 把 fuzzy 分、frecency、mtime 三路信号融合成最终排序。
 *
 * 不做的事：不监听文件系统事件（chokidar/fs.watch），不持久化，不联网。
 * 轮询而非 watcher 是刻意取舍——跨平台稳定、零原生依赖、CPU 占用可预测。
 */
import { stat } from "node:fs/promises";
import fs from "node:fs";
import path from "node:path";

import { FrecencyStore } from "./frecency.js";
import { FileIndex, type AsyncBuildHandle } from "./file-index/index.js";
import type { FuzzySearchResult, IndexedPath } from "./file-index/types.js";
import { sampleSignature } from "./file-index/signature.js";
import { scanWorkspace } from "./scanner.js";
import { isInsideGitWorkTree, runGit } from "./git-runner.js";
import type { Workspace } from "../workspace/types.js";

/** 轮询 .git/index 的间隔。 */
const POLL_INTERVAL_MS = 5000;
/** untracked 保底扫描间隔（即使 .git/index mtime 没变也扫一次）。 */
const UNTRACKED_SWEEP_MS = 30_000;
/** 重建节流：两次重建之间至少间隔这么多毫秒，避免 git 频繁刷新 index 时抖动。 */
const REBUILD_THROTTLE_MS = 5000;
/** mtime 加权的时间窗口：7 天内修改的文件获得衰减加权。 */
const MTIME_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** mtime 加权折算成 fuzzy 分的系数（fuzzy 分数量级在几十到几百，mtime 给一个温和加成）。 */
const MTYPE_BONUS_SCALE = 40;
/** find_file 选中结果的 frecency 权重。 */
export const FRECENCY_WEIGHT_SELECT = 1.0;
/** read_file/edit_file 访问的 frecency 权重（弱于显式选中）。 */
export const FRECENCY_WEIGHT_ACCESS = 0.6;
/** 后台 mtime 扫描每批 stat 的文件数。 */
const MTIME_BATCH = 64;

export type ProjectIndexSearchOptions = {
  limit?: number;
  extension?: string;
  directory?: string;
  includeDirectories?: boolean;
};

export type ProjectIndexSearchResult = {
  results: Array<FuzzySearchResult & { frecency: number; mtimeBoost: number }>;
  /** 索引是否仍在渐进构建（结果可能不完整）。 */
  partial: boolean;
  /** 当前已就绪的路径数。 */
  readyCount: number;
  /** 去重后的总路径数。 */
  totalCount: number;
};

export type ProjectIndexStats = {
  totalCount: number;
  readyCount: number;
  partial: boolean;
  usedGit: boolean;
  frecencySize: number;
};

export type StartOptions = {
  /** 为 true 时，等待"第一批路径可查询"再返回（默认 true）。 */
  waitForQueryable?: boolean;
  signal?: AbortSignal;
};

export class ProjectIndexService {
  private readonly workspace: Workspace;
  private readonly index = new FileIndex();
  private frecency = new FrecencyStore();
  /** 相对路径 → mtime(ms) 的后台缓存，未 stat 到的不在 map 里。 */
  private readonly mtimes = new Map<string, number>();
  private entries: IndexedPath[] = [];
  private lastSignature = 0;
  private lastBuildAt = 0;
  private usedGit = false;
  /**
   * v1.2.2：已挂载 reference 的 absDir → 前缀（"@<name>/"）。
   * 用于 recordAccess 判断（@ 前缀直接 return）+ attachReference/detachReference 管理。
   */
  private readonly rootPrefixes = new Map<string, string>();

  private pollTimer: NodeJS.Timeout | null = null;
  private untrackedAt = 0;
  private buildHandle: AsyncBuildHandle | null = null;
  private mtimeController: AbortController | null = null;
  private disposed = false;
  private rebuilding = false;

  constructor(workspace: Workspace) {
    this.workspace = workspace;
  }

  /** 首次启动：扫描 + 建索引 + 开轮询。 */
  async start(options: StartOptions = {}): Promise<void> {
    const waitForQueryable = options.waitForQueryable !== false;
    await this.rebuild({ waitForQueryable, signal: options.signal });
    this.schedulePoll();
  }

  /**
   * 模糊查询并融合 frecency/mtime。
   *
   * 排序键 = fuzzy 分 + frecency×权重 + mtime 衰减加成；三者都归一到 fuzzy 分的数量级。
   * 空 query 时 FileIndex 返回顶层条目，这里再按 frecency/mtime 重排，给出"最近文件"。
   */
  search(query: string, options: ProjectIndexSearchOptions = {}): ProjectIndexSearchResult {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
    const extension = options.extension?.startsWith(".") ? options.extension : options.extension ? `.${options.extension}` : undefined;
    const directory = normalizeDirectory(options.directory);

    // 先用一个较大的候选集跑 fuzzy，过滤后再截断，避免过滤后数量不足。
    const candidateLimit = extension || directory ? Math.min(limit * 5, this.index.totalCount || limit * 5) : limit;
    const { results: fuzzy, partial } = this.index.search(query, candidateLimit, {
      includeDirectories: options.includeDirectories === true,
    });

    const now = Date.now();
    const filtered = fuzzy.filter((r) => {
      if (extension && !r.path.endsWith(extension)) return false;
      if (directory) {
        if (r.path.endsWith("/")) {
          if (!(`${r.path}`.startsWith(directory))) return false;
        } else if (!r.path.startsWith(directory)) return false;
      }
      return true;
    });

    const ranked = filtered.map((r) => {
      const frecency = this.frecency.weight(r.path, now);
      const mtimeBoost = this.mtimeBoost(r.path, now);
      return {
        ...r,
        frecency,
        mtimeBoost,
        score: r.score + frecency * 60 + mtimeBoost,
      };
    });

    ranked.sort((a, b) => b.score - a.score);
    const top = ranked.slice(0, limit);

    return {
      results: top,
      partial,
      readyCount: this.index.ready,
      totalCount: this.index.totalCount,
    };
  }

  /** 记录一次"用户从结果里选中/打开了某文件"（find_file 选中、read_file、edit_file）。 */
  recordAccess(path: string, weight: number = FRECENCY_WEIGHT_ACCESS): void {
    // v1.2.2：reference 路径不 boost frecency（兑现 v1.2.1 stage §6.2 伏笔）。
    // 理由：frecency 是 "workspace 内热点"，跨项目搜索时混入 reference 路径会污染排序。
    if (path.startsWith("@")) return;
    this.frecency.touch(normalizePath(path), weight, Date.now());
  }

  /**
   * v1.2.2：把 reference absDir 加入索引。
   *
   * 走 walker 遍历 absDir 下所有文件，路径前缀加 `@<name>/` 后喂给 FileIndex。
   * 增量调用——已有 rootPrefixes 时跳过（幂等）。
   *
   * 同步实现：reference 目录通常几百到几千文件，遍历 + 索引同步可接受；
   * 大型 reference 可在未来改期用异步版本（与 FileIndex.loadFromFileListAsync 同形态）。
   */
  attachReference(absDir: string, name: string): void {
    const prefix = `@${name}/`;
    if (this.rootPrefixes.has(absDir)) return;
    this.rootPrefixes.set(absDir, prefix);

    // 同步遍历 absDir（不走 Workspace.walkFiles 因为 reference 在 workspace 外）
    const entries: IndexedPath[] = [];
    const seen = new Set<string>();
    const add = (relPath: string, isDir: boolean) => {
      const key = isDir && !relPath.endsWith("/") ? `${relPath}/` : relPath;
      if (!seen.has(key)) {
        seen.add(key);
        entries.push({
          path: `${prefix}${key}`,
          isDirectory: isDir,
        });
      }
    };
    walkAbsDir(absDir, "", add);

    this.index.addPaths(entries);
    // mtime cache 暂不维护（reference 路径在 find_file 排序里主要靠 frecency/mtime 二选一；
    // mtime 缓存对 reference 收益低，PR-4 不引入额外复杂度）。
  }

  /**
   * v1.2.2：从索引移除 reference。
   *
   * @returns 移除的路径数
   */
  detachReference(name: string): boolean {
    const prefix = `@${name}/`;
    let removed = false;
    for (const [absDir, pfx] of this.rootPrefixes) {
      if (pfx === prefix) {
        this.rootPrefixes.delete(absDir);
        removed = true;
        break;
      }
    }
    return this.index.removePathsWhere((p: string) => p.startsWith(prefix)) > 0 || removed;
  }

  /**
   * v1.2.2：列出已挂载的 reference roots（absDir → name）。
   * 测试和 gate.classifyPath 反向使用。
   */
  listReferenceRoots(): ReadonlyMap<string, string> {
    const out = new Map<string, string>();
    for (const [absDir, prefix] of this.rootPrefixes) {
      // prefix 形如 "@sdk/" → name "sdk"
      const name = prefix.replace(/^@/, "").replace(/\/$/, "");
      out.set(absDir, name);
    }
    return out;
  }

  /**
   * v1.2.1：取某路径当前归一化 frecency 权重（0..1）。
   * grep 排序层用此字段把"用户最近看过/写过"的文件排前面。
   * 路径必须先经 normalizePath 归一化（与 recordAccess 保持一致）。
   */
  getFrecency(path: string, now: number = Date.now()): number {
    return this.frecency.weight(normalizePath(path), now);
  }

  /** 记录一次 find_file 搜索：对返回的前若干个结果施加一个较弱的"曝光"信号。 */
  recordSearch(paths: string[]): void {
    // 注意：这里不是"选中"，所以权重很弱，只用于让刚搜到的文件在短时间内更容易再次出现。
    const now = Date.now();
    for (const p of paths.slice(0, 10)) {
      this.frecency.touch(normalizePath(p), 0.15, now);
    }
  }

  getStats(): ProjectIndexStats {
    return {
      totalCount: this.index.totalCount,
      readyCount: this.index.ready,
      partial: this.index.ready < this.index.totalCount,
      usedGit: this.usedGit,
      frecencySize: this.frecency.size,
    };
  }

  /** 文件条目数（不含目录）。overview 用它报告项目规模。 */
  getFileCount(): number {
    return this.entries.reduce((n, e) => n + (e.isDirectory ? 0 : 1), 0);
  }

  /** 目录条目数。overview 用它报告项目规模。 */
  getDirectoryCount(): number {
    return this.entries.reduce((n, e) => n + (e.isDirectory ? 1 : 0), 0);
  }

  /** 等待首次全量构建完成（测试 / 需要确定 totalCount 的场景用）。 */
  async whenReady(): Promise<void> {
    await this.buildHandle?.done;
  }

  dispose(): void {
    this.disposed = true;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.mtimeController?.abort();
    this.mtimeController = null;
  }

  // ───────────────────────── 内部：重建与轮询 ─────────────────────────

  private async rebuild(opts: { waitForQueryable: boolean; signal?: AbortSignal }): Promise<void> {
    if (this.rebuilding) return;
    this.rebuilding = true;
    try {
      const scan = await scanWorkspace(this.workspace, opts.signal);
      // 采样签名相同→文件集合未变，跳过重建（但仍刷新 usedGit 等元数据）。
      if (scan.entries.length > 0 && scan.signature === this.lastSignature && this.index.totalCount > 0) {
        this.usedGit = scan.usedGit;
        return;
      }

      this.entries = scan.entries;
      this.lastSignature = scan.signature;
      this.usedGit = scan.usedGit;
      this.lastBuildAt = Date.now();

      // 合并旧 frecency：重建后只保留仍存在的路径，避免已删除文件污染排序。
      const existing = new Set(scan.entries.map((e) => e.path));
      this.frecency = this.frecency.retain(existing);

      this.buildHandle = this.index.loadFromFileListAsync(scan.entries);
      if (opts.waitForQueryable) {
        await this.buildHandle.queryable;
      }
      // 不 await done：让渐进构建在后台继续，service 立即可查询。
      void this.buildHandle.done.then(() => this.sweepMtimes());
    } finally {
      this.rebuilding = false;
    }
  }

  private schedulePoll(): void {
    if (this.disposed) return;
    this.pollTimer = setTimeout(() => {
      void this.poll();
    }, POLL_INTERVAL_MS);
  }

  private async poll(): Promise<void> {
    if (this.disposed) return;
    try {
      const now = Date.now();
      const throttled = now - this.lastBuildAt < REBUILD_THROTTLE_MS;
      const doUntrackedSweep = now - this.untrackedAt >= UNTRACKED_SWEEP_MS;

      let shouldRebuild = doUntrackedSweep;
      if (!throttled) {
        const changed = await this.gitIndexChanged();
        if (changed) shouldRebuild = true;
      }

      if (shouldRebuild) {
        this.untrackedAt = now;
        await this.rebuild({ waitForQueryable: false });
      }
    } catch {
      // 轮询失败不应让服务崩溃；下个周期自然重试。
    } finally {
      this.schedulePoll();
    }
  }

  /**
   * 通过 .git/index 的 mtime 判断 tracked 集合是否可能变化。
   *
   * 非 git 仓库直接返回 false（兜底的 workspace 遍历不依赖 mtime，靠 30s 保底扫描）。
   * 用 fs.stat 而非 fs.watch：稳定、无需清理监听句柄。
   */
  private async gitIndexChanged(): Promise<boolean> {
    const inGit = await isInsideGitWorkTree(this.workspace.root).catch(() => false);
    if (!inGit) return false;
    try {
      const st = await stat(path.join(this.workspace.root, ".git", "index"));
      // mtime 比上次构建新 → 可能有 add/rm/checkout。
      return st.mtimeMs > this.lastBuildAt;
    } catch {
      return false;
    }
  }

  /**
   * 后台渐进 stat 文件 mtime，填充 mtimes 缓存。
   *
   * 只 stat 文件（不 stat 目录），每批 MTIME_BATCH 个后让步事件循环；任何时刻只有一次
   * 扫描在跑（mtimeController 用于重建时中断旧扫描）。
   */
  private async sweepMtimes(): Promise<void> {
    this.mtimeController?.abort();
    const controller = new AbortController();
    this.mtimeController = controller;
    const signal = controller.signal;

    const files = this.entries.filter((e) => !e.isDirectory).map((e) => e.path);
    for (let i = 0; i < files.length; i += MTIME_BATCH) {
      if (signal.aborted || this.disposed) return;
      const batch = files.slice(i, i + MTIME_BATCH);
      await Promise.all(
        batch.map(async (rel) => {
          try {
            const abs = path.join(this.workspace.root, rel);
            const st = await stat(abs);
            if (!signal.aborted) this.mtimes.set(rel, st.mtimeMs);
          } catch {
            // 文件可能已删除或无权限，忽略。
          }
        }),
      );
      // 每批让步一次事件循环。
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  private mtimeBoost(relPath: string, now: number): number {
    const mtime = this.mtimes.get(relPath);
    if (mtime === undefined) return 0;
    const age = Math.max(0, now - mtime);
    if (age >= MTIME_WINDOW_MS) return 0;
    // 线性衰减到 0：刚修改的文件拿满加成，7 天前为 0。
    const freshness = 1 - age / MTIME_WINDOW_MS;
    return freshness * MTYPE_BONUS_SCALE;
  }
}

/** 归一化路径分隔符并去掉可能的 "./" 前缀，让 frecency 键与索引路径一致。 */
function normalizePath(p: string): string {
  return p.replace(/\\/gu, "/").replace(/^\.\//u, "");
}

/** 把 directory 参数归一化成 "prefix/" 形式（根目录返回 undefined）。 */
function normalizeDirectory(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  const normalized = normalizePath(dir).replace(/\/+$/u, "");
  if (normalized === "" || normalized === ".") return undefined;
  return `${normalized}/`;
}

/**
 * 仅供测试/overview 复用：直接触发一次 untracked 扫描并重建。
 * 生产代码走 5s 轮询，不直接调它。
 */
export async function debugForceRebuild(service: ProjectIndexService): Promise<void> {
  await (service as unknown as { rebuild(opts: { waitForQueryable: boolean }): Promise<void> }).rebuild({
    waitForQueryable: true,
  });
}

/** 暴露给 overview 的只读 git 辅助（避免 overview 再实现一份 spawn）。 */
export { runGit };

/**
 * 同步遍历绝对路径下的所有文件（含目录条目），调用方通过 callback 接收 `(relPath, isDir)`。
 *
 * 与 Workspace.walkFiles 的区别：reference absDir 不在 workspace 内，workspace 不能遍历；
 * 这里走 fs.readdirSync 直接同步遍历（depth-first，递归但非懒）。
 *
 * 简单跳过 symlink（不跟随，避免 reference 缓存目录里有恶意 symlink）；跳过隐藏目录（dot）。
 */
function walkAbsDir(
  absDir: string,
  relBase: string,
  visit: (relPath: string, isDir: boolean) => void,
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return; // ENOENT / EACCES 等——reference 缓存消失时静默跳过
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue; // 跳过隐藏目录
    let stat: fs.Stats | undefined;
    if (entry.isSymbolicLink()) continue; // 不跟随 symlink
    if (!entry.isDirectory() && !entry.isFile()) continue;
    const childAbs = path.join(absDir, entry.name);
    const childRel = relBase === "" ? entry.name : `${relBase}/${entry.name}`;
    if (entry.isDirectory()) {
      visit(childRel, true);
      walkAbsDir(childAbs, childRel, visit);
    } else if (entry.isFile()) {
      visit(childRel, false);
    }
    void stat;
  }
}

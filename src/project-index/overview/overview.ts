/**
 * ProjectOverviewService：聚合"项目全貌"。
 *
 * 数据来源（全部只读、本地、best-effort）：
 *  - 顶层目录扫描（workspace.listFiles），折叠 node_modules/dist 等噪声；
 *  - README 前若干行截断；
 *  - package.json 等标记文件（经 workspace.readFile，受路径边界保护）；
 *  - git：branch、最近 10 条 commit（v1.2.1 起结构化）、未提交计数（经 ../git-runner，每个命令独立超时）；
 *  - 规模：优先用可选的 ProjectIndexService（已统计好文件/目录数），未就绪时降级。
 *
 * 预算：整体用 Promise.race 卡在 timeoutMs（compact 2000ms / 工具调用 2000ms）。
 * 任何子项失败都降级为 null/空数组，绝不因 overview 让会话启动失败。
 *
 * fingerprint：把影响 compact 段的关键字段（type、git HEAD、fileCount、顶层目录、
 * readme 修改时间）哈希成一个字符串。runtime 每轮用它判断是否需要重建静态段。
 */
import { createHash } from "node:crypto";

import type { Workspace } from "../../workspace/types.js";
import { runGit } from "../git-runner.js";
import type { ProjectIndexSearcher } from "../../tools/types.js";
import { detectProject, languageForExtension, languagesFromExtensions } from "./detect.js";
import type { LanguageRatio, ProjectOverview, RecentCommit } from "./types.js";

const README_CANDIDATES = ["README.md", "README.MD", "README", "readme.md", "README.rst", "README.txt"];
const README_MAX_LINES = 30;
const README_MAX_CHARS = 600;
const TOP_LEVEL_LIMIT = 12;
/** 顶层默认折叠的噪声目录（不展示在 overview 里，避免占满 12 个名额）。 */
const NOISE_DIRS = new Set([
  "node_modules", "dist", "build", ".git", ".next", "coverage", "target",
  "out", "vendor", "__pycache__", ".idea", ".vscode", ".turbo", ".cache",
]);
const RECENT_COMMITS_LIMIT = 10;
/**
 * git log 分隔符：unit separator (0x1F) 是 ASCII 控制字符，不会出现在 commit subject
 * 里（subject 通常是自然语言），避免当 hash/subject/dateISO 任一字段含分隔符时误判。
 * 比起 tab 或换行更稳。
 */
const GIT_LOG_FIELD_SEP = "\x1f";

export type GetOverviewOptions = {
  compact?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export class ProjectOverviewService {
  private lastFingerprint = "";

  constructor(
    private readonly workspace: Workspace,
    /** 可选：启用 projectIndex 时传入，用于规模统计；未启用时 overview 自行降级统计。 */
    private readonly index?: { getFileCount(): number; getDirectoryCount(): number },
  ) {}

  async getOverview(options: GetOverviewOptions = {}): Promise<ProjectOverview> {
    const timeoutMs = options.timeoutMs ?? 2000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    options.signal?.addEventListener("abort", () => controller.abort(), { once: true });

    try {
      return await this.build(controller.signal);
    } catch {
      // 超时或任意子步骤失败：返回最小骨架，保证启动不被 overview 拖垮。
      return this.emptySkeleton();
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 计算一次 compact 全貌；若指纹与上次不同则刷新缓存并返回该全貌（调用方据此重建
   * 静态段），否则返回 null。与 fingerprintChanged 的区别：它直接给出新值，避免
   * "先查是否变化、再取一次"的双重开销。
   */
  async getOverviewIfChanged(signal?: AbortSignal): Promise<ProjectOverview | null> {
    const overview = await this.getOverview({ compact: true, timeoutMs: 500, signal });
    const fp = fingerprint(overview);
    if (fp !== this.lastFingerprint) {
      this.lastFingerprint = fp;
      return overview;
    }
    return null;
  }

  /**
   * 返回当前 overview 的指纹；若与上次不同则内部更新并返回 true（调用方据此重建静态段）。
   * 传 `force` 可强制重新计算并刷新缓存的指纹。
   */
  async fingerprintChanged(signal?: AbortSignal, force = false): Promise<boolean> {
    if (force) {
      await this.getOverviewIfChanged(signal);
      return true;
    }
    return (await this.getOverviewIfChanged(signal)) !== null;
  }

  get currentFingerprint(): string {
    return this.lastFingerprint;
  }

  private async build(signal: AbortSignal): Promise<ProjectOverview> {
    // 顶层列表是其他探测的基础（类型检测、README、目录项），先拿到。
    const entries = await this.workspace.listFiles(".");
    const topLevelNames = new Set(entries.map((e) => e.name));

    const [packageJson, readme, git, extCounter] = await Promise.all([
      this.readPackageJson(topLevelNames, signal),
      this.readReadme(topLevelNames, signal),
      this.collectGit(signal),
      this.countExtensions(entries, signal),
    ]);

    const detection = detectProject({ topLevelNames, packageJson });

    // 语言：类型检测给出的语言优先；unknown 时用扩展名统计兜底。
    const languages = detection.languages.length > 0
      ? detection.languages
      : languagesFromExtensions(extCounter);

    // v1.2.1：语言占比（按扩展名聚合，与 languages 字段分离——languages 走类型
    // 启发式保证 npm/go 等项目类型的主要语言可见，languageRatios 走真实扩展名统计）。
    const languageRatios = computeLanguageRatios(extCounter);

    const topLevel = this.buildTopLevel(entries);

    const scale = this.index
      ? { fileCount: this.index.getFileCount(), directoryCount: this.index.getDirectoryCount() }
      : await this.estimateScale(entries);

    return {
      type: detection.type,
      languages,
      languageRatios,
      frameworks: detection.frameworks,
      entrypoints: detection.entrypoints,
      readme,
      topLevel,
      git,
      scale,
    };
  }

  private async readPackageJson(
    topLevelNames: Set<string>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    if (!topLevelNames.has("package.json")) return null;
    try {
      const text = await this.workspace.readFile("package.json");
      if (signal.aborted) return null;
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private async readReadme(
    topLevelNames: Set<string>,
    signal: AbortSignal,
  ): Promise<{ path: string; excerpt: string } | null> {
    const name = README_CANDIDATES.find((candidate) => topLevelNames.has(candidate));
    if (!name) return null;
    try {
      const text = await this.workspace.readFile(name);
      if (signal.aborted) return null;
      const lines = text.split(/\r?\n/u).filter((l) => l.trim().length > 0);
      const excerpt = lines.slice(0, README_MAX_LINES).join("\n").slice(0, README_MAX_CHARS);
      // 空 README（0 字节或只有空白行）视为无 README：不渲染空的 "README:" 块。
      return excerpt.trim().length > 0 ? { path: name, excerpt } : null;
    } catch {
      return null;
    }
  }

  private async collectGit(signal: AbortSignal): Promise<ProjectOverview["git"]> {
    // 三个只读 git 命令各自独立超时/失败；任一失败就把对应字段降级，不让一项拖垮整体。
    const [branch, commits, status] = await Promise.all([
      runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: this.workspace.root, timeoutMs: 1500, signal })
        .then((r) => (r.ok ? r.stdout.trim() || null : null))
        .catch(() => null),
      // v1.2.1：commit 改为结构化（shortHash / subject / dateISO），用 unit separator
      // 防止 subject 含分隔符导致解析错位。
      runGit(
        ["log", `-${RECENT_COMMITS_LIMIT}`, `--pretty=format:%h${GIT_LOG_FIELD_SEP}%s${GIT_LOG_FIELD_SEP}%aI`],
        { cwd: this.workspace.root, timeoutMs: 1500, signal },
      )
        .then((r) => (r.ok ? parseGitLog(r.stdout) : []))
        .catch(() => [] as RecentCommit[]),
      runGit(["status", "--porcelain"], { cwd: this.workspace.root, timeoutMs: 1500, signal })
        .then((r) => (r.ok ? r.stdout.split(/\r?\n/u).filter(Boolean).length : null))
        .catch(() => null),
    ]);

    if (branch === null && commits.length === 0 && status === null) return null;
    return { branch, recentCommits: commits, uncommittedCount: status };
  }

  private buildTopLevel(entries: Awaited<ReturnType<Workspace["listFiles"]>>): ProjectOverview["topLevel"] {
    return entries
      .filter((e) => !NOISE_DIRS.has(e.name))
      // 过滤 macOS 噪声隐藏文件（.DS_Store 无信息量；.gitignore/.env.example 等保留）。
      .filter((e) => e.name !== ".DS_Store")
      // 目录优先：src/ 这类最有信息量的顶层目录不能被 12 个文件名挤掉
      //（readdir 顺序通常文件在前，小仓库尤其常见，会"丢了森林"）。
      .sort((a, b) => (a.type === b.type ? 0 : a.type === "directory" ? -1 : 1))
      .slice(0, TOP_LEVEL_LIMIT)
      .map((e) => ({ name: e.name, type: e.type as "dir" | "file" }));
  }

  /**
   * 没有 FileIndex 时的规模兜底：只统计顶层（不递归，避免 overview 变成全量遍历）。
   * 这是个粗略估计，文本里会措辞为"顶层规模"。
   */
  private async estimateScale(entries: Awaited<ReturnType<Workspace["listFiles"]>>): Promise<{ fileCount: number; directoryCount: number }> {
    let directoryCount = 0;
    let fileCount = 0;
    for (const e of entries) {
      if (e.type === "directory") directoryCount += 1;
      else fileCount += 1;
    }
    return { fileCount, directoryCount };
  }

  /** 扩展名统计只扫顶层文件（深层统计留给 FileIndex）。 */
  private async countExtensions(
    entries: Awaited<ReturnType<Workspace["listFiles"]>>,
    _signal: AbortSignal,
  ): Promise<Map<string, number>> {
    const counter = new Map<string, number>();
    for (const e of entries) {
      if (e.type !== "file") continue;
      const dot = e.name.lastIndexOf(".");
      if (dot > 0) {
        const ext = e.name.slice(dot).toLowerCase();
        counter.set(ext, (counter.get(ext) ?? 0) + 1);
      }
    }
    return counter;
  }

  private emptySkeleton(): ProjectOverview {
    return {
      type: "unknown",
      languages: [],
      languageRatios: [],
      frameworks: [],
      entrypoints: [],
      readme: null,
      topLevel: [],
      git: null,
      scale: { fileCount: 0, directoryCount: 0 },
    };
  }
}

/** 把影响 compact 段的关键字段哈希成稳定指纹。 */
function fingerprint(overview: ProjectOverview): string {
  const key = [
    overview.type,
    overview.languages.join(","),
    // v1.2.1：languageRatios 是 languages 的细化，fileCount 变化会反映到 ratio；
    // 但 languages 字符串已捕获语言集合，ratio 顺序变动不影响 compact 段（紧凑段不渲染）。
    // 这里仍加入以防未来 compact 段渲染 ratio 信息。
    (overview.languageRatios ?? []).map((r) => `${r.name}:${r.fileCount}`).join(","),
    overview.frameworks.join(","),
    overview.scale.fileCount,
    overview.scale.directoryCount,
    overview.topLevel.map((t) => t.name).join(","),
    overview.git?.branch ?? "",
    overview.git?.uncommittedCount ?? "",
    overview.readme?.excerpt.length ?? 0,
    // recentCommits 不进 fingerprint：紧凑段不渲染它们（只显示 branch + uncommittedCount），
    // 不应让每次新 commit 都触发静态段重建。
  ].join("|");
  return createHash("sha1").update(key).digest("hex").slice(0, 16);
}

/**
 * 把 git log 输出（多行，每行 hash\x1fsubject\x1fdateISO）解析成结构化数组。
 * 字段缺失或解析失败时该条被丢弃（不抛错——overview 的容错原则）。
 */
function parseGitLog(stdout: string): RecentCommit[] {
  if (!stdout) return [];
  const result: RecentCommit[] = [];
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(GIT_LOG_FIELD_SEP);
    if (parts.length < 3) continue;
    const [shortHash, subject, dateISO] = parts;
    if (!shortHash || !subject || !dateISO) continue;
    result.push({ shortHash, subject, dateISO });
  }
  return result;
}

/**
 * 按扩展名统计算出每种语言的占比（按 fileCount 降序，最多 5 项）。
 * 与 fields detection 的 languages 字段分离：languages 走类型启发式（保证 npm/go 等
 * 项目类型的主要语言可见），languageRatios 走纯扩展名统计（更"真实"）。
 *
 * 完整版工具渲染；紧凑段不消费。
 */
function computeLanguageRatios(extCounter: Map<string, number>, limit = 5): LanguageRatio[] {
  // 复用 detect.ts 的 EXT_LANGUAGE 映射（按扩展名归类）
  const byLang = new Map<string, number>();
  for (const [ext, count] of extCounter) {
    const lang = languageForExtension(ext);
    if (lang) byLang.set(lang, (byLang.get(lang) ?? 0) + count);
  }
  const total = Array.from(byLang.values()).reduce((a, b) => a + b, 0);
  if (total === 0) return [];
  return Array.from(byLang.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([name, fileCount]) => ({ name, fileCount, ratio: fileCount / total }));
}

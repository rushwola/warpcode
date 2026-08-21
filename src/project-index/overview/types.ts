/**
 * project_overview 的结构化数据类型。
 *
 * overview 把"项目全貌"收敛成一份小而稳定的数据：类型、语言、框架、入口、README 摘要、
 * 顶层目录、git 状态、规模。它有两种渲染形态：
 *  - compact：注入静态 system prompt（~300B），每轮随缓存发送，常驻上下文；
 *  - full：project_overview 工具返回（~2KB），模型按需查询。
 */

export type ProjectType =
  | "node"
  | "typescript"
  | "python"
  | "go"
  | "rust"
  | "java"
  | "dotnet"
  | "ruby"
  | "php"
  | "unknown";

export type RecentCommit = {
  /** 短 hash（7 位），用于模型在前端展示或作 issue 引用。 */
  shortHash: string;
  /** commit subject（首行），可能含中文。 */
  subject: string;
  /** ISO 8601 时间戳（author date），用于按时间排序或显示。 */
  dateISO: string;
};

export type LanguageRatio = {
  /** 语言名（与 languages 字段的同一字符串）。 */
  name: string;
  /** 占比 0..1（按构成该语言的扩展名文件数 / 总识别文件数）。 */
  ratio: number;
  /** 该语言的文件数（按扩展名聚合）。 */
  fileCount: number;
};

export type ProjectOverview = {
  /** 探测到的项目类型（由标记文件决定，unknown 表示未识别）。 */
  type: ProjectType;
  /** 主要语言列表（按文件扩展名统计，最多 5 个）。 */
  languages: string[];
  /**
   * v1.2.1：语言占比详情（按 fileCount 降序，最多 5 项）。
   * 完整版（project_overview 工具调用）渲染；紧凑段（静态 system prompt）不消费，
   * 因此对 fingerprint 变化无影响。languages 字段仍保留以兼容现有渲染逻辑。
   */
  languageRatios?: LanguageRatio[];
  /** 探测到的框架名（如 next、express、django），未识别为空数组。 */
  frameworks: string[];
  /** 可能的入口文件（package.json bin/main、go.mod、Cargo.toml 等推断）。 */
  entrypoints: string[];
  /** README 摘要：前若干行截断后的纯文本；无 README 为 null。 */
  readme: { path: string; excerpt: string } | null;
  /** 顶层目录列表（已折叠噪声目录，最多 12 项），可带子 README note。 */
  topLevel: Array<{ name: string; type: "dir" | "file"; note?: string }>;
  /** git 状态；非 git 仓库或探测失败为 null。 */
  git: {
    branch: string | null;
    /**
     * v1.2.1：最近 10 条 commit（结构化）。
     * 紧凑段不渲染（只显示 branch + uncommittedCount），所以对 fingerprint 稳定。
     * 完整版（project_overview 工具调用）渲染为完整条目。
     */
    recentCommits: RecentCommit[];
    uncommittedCount: number | null;
  } | null;
  /** 规模指标：文件/目录计数（来自 FileIndex，未就绪时降级为顶层统计）。 */
  scale: {
    fileCount: number;
    directoryCount: number;
  };
};

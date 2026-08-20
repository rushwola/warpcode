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

export type ProjectOverview = {
  /** 探测到的项目类型（由标记文件决定，unknown 表示未识别）。 */
  type: ProjectType;
  /** 主要语言列表（按文件扩展名统计，最多 5 个）。 */
  languages: string[];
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
    recentCommits: string[];
    uncommittedCount: number | null;
  } | null;
  /** 规模指标：文件/目录计数（来自 FileIndex，未就绪时降级为顶层统计）。 */
  scale: {
    fileCount: number;
    directoryCount: number;
  };
};

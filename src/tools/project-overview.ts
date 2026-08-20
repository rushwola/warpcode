/**
 * project_overview 工具：返回项目全貌的完整版本（~2KB）。
 *
 * 启动时静态 system prompt 里已经有一段 compact 全貌（priority=60），模型大多数情况下
 * 不需要再调这个工具；它的价值在于：当模型需要 README 摘要、最近提交、顶层目录等细节时，
 * 可以主动拉取完整版本，而不是用多次 list_files/cat/git 命令拼凑。
 *
 * 工具是工厂函数（createProjectOverviewTool(service)），与 createLspTool 同形态，
 * 因为它依赖长生命周期的 ProjectOverviewService，而服务由 bootstrap/宿主构造并跨 runtime 复用。
 */
import type { ProjectOverviewService } from "../project-index/overview/overview.js";
import type { JsonSchema, ToolDefinition, ToolResult } from "./types.js";

const projectOverviewInputSchema: JsonSchema = {
  type: "object",
  properties: {},
  required: [],
  additionalProperties: false,
};

export function createProjectOverviewTool(service: ProjectOverviewService): ToolDefinition {
  return {
    name: "project_overview",
    description:
      "Get a structured overview of the current project: type, languages, frameworks, entrypoints, " +
      "a README excerpt, top-level directories, git branch/recent commits/status, and overall scale. " +
      "Use this early in an unfamiliar repository to build a mental model before drilling into files.",
    inputSchema: projectOverviewInputSchema,
    isReadOnly: true,
    isConcurrencySafe: true,

    async run(_input, context): Promise<ToolResult> {
      // 工具调用给 2s 预算（比静态段的 500ms 宽松，因为模型显式等待，可以等得稍久一点）。
      const overview = await service.getOverview({ compact: false, timeoutMs: 2000, signal: context.signal });
      return {
        content: formatOverview(overview),
        metadata: {
          type: overview.type,
          languages: overview.languages,
          frameworks: overview.frameworks,
          fileCount: overview.scale.fileCount,
          directoryCount: overview.scale.directoryCount,
        },
      };
    },
  };
}

function formatOverview(o: {
  type: string;
  languages: string[];
  frameworks: string[];
  entrypoints: string[];
  readme: { path: string; excerpt: string } | null;
  topLevel: Array<{ name: string; type: string }>;
  git: { branch: string | null; recentCommits: string[]; uncommittedCount: number | null } | null;
  scale: { fileCount: number; directoryCount: number };
}): string {
  const lines: string[] = [];
  lines.push(`Project type: ${o.type}`);
  if (o.languages.length) lines.push(`Languages: ${o.languages.join(", ")}`);
  if (o.frameworks.length) lines.push(`Frameworks: ${o.frameworks.join(", ")}`);
  if (o.entrypoints.length) lines.push(`Entrypoints: ${o.entrypoints.join(", ")}`);
  lines.push(`Scale: ~${o.scale.fileCount} files across ~${o.scale.directoryCount} top-level dirs`);

  if (o.git) {
    const parts: string[] = [];
    if (o.git.branch) parts.push(`branch ${o.git.branch}`);
    if (o.git.uncommittedCount !== null) parts.push(`${o.git.uncommittedCount} uncommitted`);
    if (parts.length) lines.push(`Git: ${parts.join(", ")}`);
    if (o.git.recentCommits.length) {
      lines.push("Recent commits:");
      for (const c of o.git.recentCommits) lines.push(`  - ${c}`);
    }
  } else {
    lines.push("Git: not a git repository (or git unavailable)");
  }

  if (o.topLevel.length) {
    lines.push("Top-level:");
    for (const t of o.topLevel) {
      lines.push(`  ${t.type === "directory" ? "📁" : "📄"} ${t.name}`);
    }
  }

  if (o.readme) {
    lines.push(`README (${o.readme.path}):`);
    lines.push(o.readme.excerpt);
  }

  return lines.join("\n");
}

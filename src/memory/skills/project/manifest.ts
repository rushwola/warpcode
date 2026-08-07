/**
 * v0.20 Skill Package 的附属资源清单。
 *
 * v0.13 的 skill 只有单个 SKILL.md；v0.20 在其同目录下增加 references/、templates/、
 * examples/、scripts/ 四类附属资源。本文件只定义资源元数据（不含正文）：
 *
 * - 启动时扫描目录构建 SkillManifest，挂到 SkillDefinition.manifest；
 * - 正文不设独立工具读取，激活技能后 priority=300 段展示资源索引（完整 workspace 相对路径），
 *   模型按需用 read_file 读取。
 *
 * 这样启动开销与文件数量成正比，而不是与总字节数成正比；模型也只在真正需要某个
 * 参考文档/模板时才把它带入上下文，符合 working memory 按需加载的认知架构隐喻。
 */

/** 附属资源的四类顶层目录。 */
export type SkillResourceKind = "reference" | "template" | "example" | "script";

/** 启动时发现的单个附属资源元数据（不含正文）。 */
export interface SkillResourceEntry {
  /** 技能目录相对路径，正斜杠分隔，例如 "references/owasp-top10.md"。 */
  path: string;
  /** 资源分类，由顶层目录决定。 */
  kind: SkillResourceKind;
  /** UTF-8 字节数，用于大小限制和 UI 展示。 */
  sizeBytes: number;
  /**
   * 可选的一行描述。
   *
   * v0.20 不从 frontmatter 读取（附属文件不一定是 markdown）；
   * 若文件是 markdown 且首行是 "# 标题"，则取标题作为描述，否则用文件名（去扩展名）。
   * 后续版本可扩展为独立的 manifest 文件。
   */
  description: string;
}

/** 一个技能的完整资源清单。 */
export interface SkillManifest {
  /** 所属技能名。 */
  skillName: string;
  /** 所有附属资源，按 path 排序（保证 prompt caching 友好和确定性裁剪）。 */
  resources: SkillResourceEntry[];
}

/**
 * 顶层白名单目录 -> 资源分类的映射。
 *
 * 只有这四个目录会被扫描为附属资源；其他子目录在发现阶段静默忽略（不 warn），
 * 为未来新增资源类别留出空间，避免与旧版本行为冲突。
 */
export const RESOURCE_TOP_DIRS: Readonly<Record<string, SkillResourceKind>> = {
  references: "reference",
  templates: "template",
  examples: "example",
  scripts: "script",
};

/** 单个附属资源文件的 UTF-8 字节上限；超过在发现阶段跳过并 warn。 */
export const MAX_RESOURCE_FILE_BYTES = 64_000;

/**
 * 整个技能包（含 SKILL.md + 所有资源）的字节上限。
 *
 * 超过时仍注册已发现的资源，但按 path 排序跳过后续文件直到总和不超限，并 warn。
 * 比单资源上限宽，因为附属资源按需读取、不自动进入每轮 prompt。
 */
export const MAX_SKILL_PACKAGE_BYTES = 256_000;

/** 每个技能的附属资源文件数上限；超过按 path 排序取前 N 个，并 warn。 */
export const MAX_RESOURCES_PER_SKILL = 50;

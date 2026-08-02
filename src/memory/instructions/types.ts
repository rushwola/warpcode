/**
 * 项目指令模块类型定义。
 *
 * 项目指令（Project Instructions）是用户手写的项目约定文件，
 * 启动时自动发现并加载，注入静态 system prompt。
 */

/**
 * 指令来源层级。
 *
 * 优先级从低到高（越靠后优先级越高，system prompt 中也越靠后）：
 * - global: 用户全局 ~/.agentloom/AGENTS.md（个人偏好）
 * - parent: 父目录级联（monorepo 场景，远祖先→近祖先）
 * - project: 项目根目录（AGENTS.md/CLAUDE.md 等）
 * - extra: AGENT_LOOM_EXTRA_INSTRUCTIONS 指定的额外文件
 * - agentloom: .agentloom/AGENTS.md（AgentLoom 专属覆盖）
 */
export type InstructionScope = "global" | "parent" | "project" | "agentloom" | "extra";

/**
 * 单个加载到的指令文件。
 */
export type LoadedInstruction = {
  /** 文件绝对路径，用于在 banner 中展示来源 */
  path: string;
  /** 指令来自哪一层级，用于拼接时分组 */
  scope: InstructionScope;
  /** 文件内容（可能已截断） */
  content: string;
  /** 是否被截断（超过 40KB） */
  truncated: boolean;
};

/**
 * 检测到的疑似指令冲突。
 *
 * 冲突检测只做启发式关键词匹配（见 conflict-detect.ts），不做 NLP 语义理解。
 * 检测到冲突时在启动 banner 打 warn，不阻塞启动，最终行为遵循"后面的为准"元规则。
 */
export type DetectedConflict = {
  /** 规则类别（如"包管理器"、"测试框架"） */
  label: string;
  /** 各 scope 命中的值 */
  occurrences: Array<{ scope: InstructionScope; match: string; path: string }>;
};

/**
 * 加载完成的项目指令集合。
 *
 * 这是 memory/instructions 层的输出——纯结构化数据，不包含任何 prompt 格式。
 * Prompt 格式化由 prompt/system-prompt.ts 中的 buildProjectInstructionsSection() 负责。
 */
export type LoadedProjectInstructions = {
  /** 按加载顺序排列的指令列表（global → parent → project → extra → agentloom） */
  instructions: LoadedInstruction[];
  /** 检测到的疑似冲突（用于启动 banner 警告） */
  conflicts: DetectedConflict[];
};

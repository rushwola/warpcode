/**
 * v0.12 Auto-Memory 类型定义。
 *
 * 这个模块只描述结构化数据，不包含任何 prompt 文本格式。
 * Memory 层负责加载/保存数据；如何呈现给模型由 prompt 层决定。
 */

/**
 * 记忆四分类（借鉴 Claude Code）。
 *
 * - user：关于用户本人的稳定信息（角色、偏好、背景）
 * - feedback：用户对 AI 工作方式的明确指导
 * - project：当前项目独有的事实、决策、目标或约束
 * - reference：外部资源指针，不复制外部资源正文
 */
export type MemoryType = "user" | "feedback" | "project" | "reference";

/** 单条加载到的经验记忆。 */
export type MemoryEntry = {
  /** 主题文件绝对路径 */
  path: string;
  /** 记忆分类 */
  type: MemoryType;
  /** kebab-case 短名，同时作为文件名 */
  slug: string;
  /** 首次创建时间（ISO 8601） */
  createdAt: string;
  /** 最后更新时间（ISO 8601） */
  updatedAt: string;
  /** 记忆正文（不含 frontmatter） */
  content: string;
  /** 为什么值得跨会话记住 */
  why: string;
  /** 正文是否因为超过单文件上限而被截断 */
  truncated: boolean;
};

/** 启动时加载完成的经验记忆集合。 */
export type LoadedMemory = {
  /** 按更新时间从新到旧排列的条目 */
  entries: MemoryEntry[];
  /** 实际保留并准备注入 prompt 的正文总字节数 */
  totalBytes: number;
  /** 是否因为超过总量上限而丢弃了旧条目 */
  wasTruncated: boolean;
  /** 被总量上限丢弃的条目数量 */
  droppedCount: number;
};

/** 单个主题文件允许加载/写入的最大正文大小（字节）。 */
export const MAX_MEMORY_FILE_SIZE = 2_000;

/** write_memory 的 why 摘要最大大小（字节），避免通过索引说明绕过大小预算。 */
export const MAX_MEMORY_WHY_SIZE = 500;

/** 启动时允许注入静态 system prompt 的记忆正文+why 总大小（字节）。 */
export const MAX_TOTAL_MEMORY_SIZE = 32_000;

/** 超过多少天的记忆在 prompt 中标记为可能漂移。 */
export const MEMORY_STALE_THRESHOLD_DAYS = 30;

/** write_memory 落盘参数。 */
export type WriteMemoryParams = {
  workspaceRoot: string;
  type: MemoryType;
  slug: string;
  content: string;
  why: string;
};

/** write_memory 落盘结果。 */
export type WriteMemoryResult = {
  entry: MemoryEntry;
  /** true=首次创建，false=覆盖同 type+slug 的已有主题 */
  created: boolean;
  /** MEMORY.md 索引是否成功更新 */
  indexUpdated: boolean;
};

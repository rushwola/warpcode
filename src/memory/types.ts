/**
 * 长期记忆模块（Long-term Memory）。
 *
 * 认知架构隐喻中，长期记忆对应人脑跨会话保持的知识：
 * - 容量几乎无限
 * - 跨会话持久化（写在磁盘上）
 * - 启动时加载一次，整段会话不变
 * - 作为静态段注入 system prompt，享受 prompt caching
 *
 * v0.11 包含：
 * - instructions/：项目指令（AGENTS.md 等用户手写的项目约定）
 *
 * v0.12 包含：
 * - episodic/：AI 提议、用户确认后写入的跨会话经验记忆
 *
 * v0.13 包含：
 * - skills/：启动时披露目录、按任务激活完整正文的技能包
 */

export type {
  InstructionScope,
  LoadedInstruction,
  DetectedConflict,
  LoadedProjectInstructions,
} from "./instructions/types.js";

export type { MemoryType, MemoryEntry, LoadedMemory } from "./episodic/types.js";

/**
 * v0.13 Skills 对外类型。
 *
 * - SkillDefinition：注册表保存的技能元数据和按需正文加载函数
 * - ActiveSkill：正文加载并完成大小限制后的当前活跃技能快照
 * - SkillListEntry：提供给 Runtime/UI 的只读列表项，不暴露加载函数
 * - SkillSource：区分 LoopForge 内置技能和项目自定义技能
 */
export type {
  ActiveSkill,
  SkillDefinition,
  SkillListEntry,
  SkillSource,
} from "./skills/types.js";

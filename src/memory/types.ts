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
 * 预留（后续版本实现）：
 * - episodic/：AI 自主积累的经验记忆（v0.12）
 * - skills/：可按需加载的技能包（v0.13）
 */

export type {
  InstructionScope,
  LoadedInstruction,
  DetectedConflict,
  LoadedProjectInstructions,
} from "./instructions/types.js";

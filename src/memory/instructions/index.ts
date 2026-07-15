/**
 * 项目指令模块（Project Instructions）。
 *
 * v0.11 首个长期记忆模块：启动时自动发现并加载 AGENTS.md（及兼容文件），
 * 注入静态 system prompt，让 agent 感知项目约定。
 */
export { discoverInstructionFiles } from "./discover.js";
export { loadProjectInstructions } from "./load.js";
export { detectConflicts } from "./conflict-detect.js";
export type {
  InstructionScope,
  LoadedInstruction,
  DetectedConflict,
  LoadedProjectInstructions,
} from "./types.js";

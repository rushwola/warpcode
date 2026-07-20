/**
 * Prompt 组装模块（念头组装）。
 *
 * 提供两个核心入口：
 * - buildStaticSystemPrompt：组装整段会话不变的静态 system prompt（缓存友好）
 * - assembleModelInput：每轮调用前组装完整 ModelInput（含工作记忆裁剪、动态注入）
 */
export { buildStaticSystemPrompt } from "./system-prompt.js";
export { buildMemoryPromptSection } from "./memory-section.js";
export { assembleModelInput } from "./assembler.js";
export type {
  PromptSection,
  SystemPromptSources,
  ModelInput,
} from "./types.js";
export type { AssembleModelInputOptions } from "./assembler.js";

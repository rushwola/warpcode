/**
 * Prompt 组装模块（念头组装）。
 *
 * 认知架构隐喻中，"念头"对应从各记忆模块、工作记忆、工具能力中拉取信息，
 * 组装成一份完整的 ModelInput（发给 LLM 的所有东西）。
 *
 * 核心设计：
 * - 静态段（整段会话不变）→ buildStaticSystemPrompt，享受 prompt caching
 * - 动态段（每轮可能变化）→ assembleModelInput 中每轮注入，不缓存
 * - PromptSection 是可插拔的段：未来 memory/skills 都输出 PromptSection，
 *   按 priority 排序组装，不用改核心逻辑。
 */

import type { ToolRegistry } from "../tools/registry.js";
import type { LlmMessage, LlmToolDefinition } from "../llm/provider.js";
import type { LoadedProjectInstructions } from "../memory/instructions/types.js";
import type { LoadedMemory } from "../memory/episodic/types.js";
import type { ActiveSkill, SkillListEntry } from "../memory/skills/types.js";
import type { ProjectOverview } from "../project-index/overview/types.js";

/**
 * 一段可注入到**静态** system prompt 的内容。
 *
 * ⚠️ PromptSection 只用于静态段，不用于动态段。
 *
 * 为什么静态/动态必须分开：
 * - 静态段（身份、工具规则、todo 教育、项目指令、memory、skills）：
 *   整段会话不变，由 buildStaticSystemPrompt() 一次性组装成一条 system message，
 *   作为 prompt caching 前缀，享受缓存命中（省 90% 成本）。
 *   段与段之间按 priority 排序后拼成同一个字符串。
 * - 动态段（todo 状态、plan mode 提示）：
 *   每轮模型调用前都可能变化（todo 打勾了、进入 plan 模式了），
 *   由各自模块（如 injectTodoState()）作为独立 system 消息追加到 messages 末尾，
 *   不走 priority 排序，不参与 prompt caching。
 *
 * 如果强行让动态段也用 PromptSection，会导致：
 * 1. 静态 system message 每轮变化，prompt caching 全部失效
 * 2. 违反 OpenAI 协议约束（动态段必须在末尾，不能打断 assistant→tool_result 配对）
 * 3. 语义错位：todo 永远在最后，不应该和身份/工具规则一起按 priority 排
 *
 * 每个记忆/能力模块输出一个或多个 PromptSection，由 buildStaticSystemPrompt()
 * 按优先级顺序拼接成完整静态 system prompt。
 */
export interface PromptSection {
  /** 段标题（如 "# Project Instructions"），用于分隔和来源标注 */
  heading?: string;
  /** 段正文 */
  body: string;
  /**
   * 优先级：决定在 system prompt 中的顺序。
   * 值越大越靠后（LLM 注意力越高）。
   *
   * 约定值：
   * - 10  核心身份（"You are Warpcode..."）
   * - 20  工具使用规则（bash 风险、web 安全、edit 规范）
   * - 30  Todo 使用教育
   * - 40  持久记忆写入教育
   * - 100 Project Instructions（v0.11）
   * - 200 Episodic Memory（v0.12）
   * - 300 Active Skill（v0.13）
   * - 500 Mode-specific 提示（plan mode，v0.15.1）
   */
  priority: number;
}

/**
 * 静态 System Prompt 组装的输入源。
 *
 * 只包含"整段会话不变"的内容。动态内容（todo、plan mode 状态等）
 * 由各自模块在每轮请求前动态注入，不在这个接口里。
 */
export interface SystemPromptSources {
  /** 工具注册表（生成工具能力描述） */
  tools: ToolRegistry;
  /**
   * 工作区根目录绝对路径。
   *
   * 告诉模型当前工作目录，省一次无意义的 pwd 调用，
   * 也让模型在遇到绝对路径报错时能直接定位。
   * 属于静态信息（会话启动后不变），不破坏 prompt caching。
   */
  workspaceRoot: string;
  /** 项目指令（v0.11 提供；无指令时为 null） */
  projectInstructions: LoadedProjectInstructions | null;
  /**
   * v0.12：启动时加载的经验记忆。
   * 会话内保持不变，作为 priority=200 静态段注入 system prompt。
   */
  memory: LoadedMemory | null;
  /** v0.13：渐进披露第一层使用的可用技能元数据快照。 */
  skills?: SkillListEntry[];
  /** v0.13：当前激活技能的完整正文；未激活时为 null。 */
  activeSkill?: ActiveSkill | null;
  /**
   * v0.17：当前 shell 类型（bash / git-bash / wsl / powershell）。
   *
   * 静态注入到 identity 段，让模型知道该用什么路径风格和命令语法。
   * 属于静态信息（会话期间 shell 不会变），不破坏 prompt caching。
   */
  shellType?: string;
  /**
   * v1.2：项目全貌的 compact 版本（启动时计算，~300B）。
   *
   * 作为 priority=60 静态段注入，整段会话不变、享受 prompt caching；当 runtime 检测到
   * 指纹变化（git 切换分支、大量文件变动）时重建静态 system message。null 表示未启用
   * projectOverview 功能或探测失败（降级为不注入）。
   */
  projectOverview?: ProjectOverview | null;
  /**
   * v1.2.2：当前 reference 列表的 <available_references> 段。
   *
   * priority=70，介于 overview(60) 与 skills(90) 之间；由 ReferenceNavigationService
   * buildPromptSection() 提供。null 表示未启用 references 功能或无可见 reference。
   */
  referencesSection?: PromptSection | null;
  // 未来扩展，加字段即可，不碰核心组装逻辑：
  // mode: AgentMode;                               // v0.15.1
}

/**
 * 一次模型调用的完整输入。
 *
 * assembleModelInput() 返回这个结构，main loop 直接把 messages 和 tools
 * 传给 provider.streamChat()。
 */
export interface ModelInput {
  /** 完整的消息数组（system + 历史 + 动态注入段），可以直接发给 LLM */
  messages: LlmMessage[];
  /** 工具 schema 定义 */
  tools: LlmToolDefinition[];
  /** 组装过程中的元信息，用于日志/UI 展示/调试 */
  meta: {
    /** 是否发生了上下文裁剪 */
    wasTrimmed: boolean;
    /** 裁剪前的 token 估算值 */
    tokensBeforeTrim: number;
    /** 裁剪后的 token 估算值 */
    tokensAfterTrim: number;
    /** 本轮注入的动态段名称列表（如 ["todo"]） */
    injectedDynamicSections: string[];
    /**
     * prepareForInference 的原始返回值。
     * 调用方（run-agent）可以用它触发 onContextPrepared 回调，
     * 不需要 assembler 知道 UI 的存在。
     */
    contextResult: import("../working-memory/context.js").PrepareForInferenceResult;
  };
}

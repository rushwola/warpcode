/**
 * ModelInput 组装器。
 *
 * assembleModelInput() 是念头组装的统一入口：它编排工作记忆裁剪、
 * 动态段注入（todo、未来的 plan mode）、工具定义导出，返回一份可以直接
 * 传给 provider.streamChat() 的完整 ModelInput。
 *
 * 设计原则：
 * - main loop（run-agent.ts）不应该自己散落调用 prepareForInference + injectTodoState
 *   + tools.toLlmToolDefinitions()——这些都是"组装给模型的输入"的步骤，
 *   统一由 assembler 编排。
 * - 静态 system prompt（buildStaticSystemPrompt 的结果）作为参数传入，
 *   它在整个会话期间不变，由调用方缓存复用。
 * - assembler 是纯数据组装函数：输入数据，输出 ModelInput，不触发 UI 回调、
 *   不持有 provider 引用、不做副作用操作（debug 日志除外）。
 *   这样 assembler 可以在测试、TUI、Web IDE 等任何场景复用，
 *   不需要 mock 模型 provider 或 UI。
 * - 最小依赖原则：assembler 只接收它真正需要的数据（contextWindowSize 数字
 *   而不是整个 LlmProvider），调用方负责准备好这些数据。
 */

import type { LlmMessage, LlmToolDefinition } from "../llm/provider.js";
import type { PermissionMode } from "../permissions/types.js";
import type { ToolRegistry } from "../tools/registry.js";
import { prepareForInference } from "../working-memory/context.js";
import { injectPlanModeNotice } from "../working-memory/plan-mode/inject.js";
import { injectTodoState } from "../working-memory/todo/inject.js";
import type { TodoItem } from "../working-memory/todo/types.js";
import { injectMcpState, type McpPromptSource } from "./mcp-section.js";
import { injectWorkspaceDiagnostics } from "../project-index/diagnostics/workspace-diagnostics.js";
import { injectWorkspaceActivity } from "./workspace-activity/inject.js";
import type { WorkspaceActivity } from "../runtime/types.js";
import type { ModelInput } from "./types.js";

/**
 * assembleModelInput 的输入参数。
 */
export interface AssembleModelInputOptions {
  /** 已经构建好的静态 system prompt（整段会话不变） */
  staticSystemPrompt: LlmMessage;
  /** 不含 system prompt 的对话历史 */
  history: LlmMessage[];
  /**
   * 模型的 context window 大小（tokens）。
   *
   * 为什么直接传数字而不是传 LlmProvider？
   * - assembler 只需要这个数字来判断是否裁剪，不需要 streamChat() 能力
   * - 避免 assembler 依赖整个 LlmProvider 接口，保持最小依赖
   * - 调用方（run-agent）持有 provider，负责提前查好传进来
   * - 测试时直接传一个数字即可，不需要 mock provider
   */
  contextWindowSize: number;
  /**
   * 为模型输出预留的 token 数。来自 model.limit.output；缺省时 prepareForInference
   * 用内置默认 20K。声明了输出上限的模型应据此少预留，给输入留更多空间。
   */
  reserveForOutput?: number;
  /** 工具注册表 */
  tools: ToolRegistry;
  /** 当前 todo state（从 RunningSession 获取） */
  todos: TodoItem[];
  /**
   * v1.0 MCP（可选）：MCP 注入数据来源。
   *
   * 未配置 MCP 时不传；配置了则由 McpRegistry 实现，assembler 用它结合
   * 会话级已加载集合决定本轮导出哪些 MCP schema、是否追加延迟清单尾消息。
   */
  mcpSource?: McpPromptSource;
  /**
   * v1.0 MCP：本会话已从 deferred 实体化的工具全名集合（从 RunningSession 获取）。
   * 未配置 MCP 时可省略。
   */
  loadedMcpTools?: Set<string>;
  /**
   * 当前权限模式（从 PermissionGate 获取）。
   *
   * 为 "plan" 时在 messages 末尾追加 Plan Mode 只读约束提示。
   */
  mode: PermissionMode;
  /**
   * v1.2 workspace 诊断动态段文本（可选）：已由 runtime 经 WorkspaceDiagnosticsInjector
   * 异步构建好的 <workspace_diagnostics> 段；非空时在裁剪后、工具导出前注入为尾消息。
   * 与静态段不同：错误集合每轮变化，不能进缓存前缀，故走动态注入。
   */
  workspaceDiagnosticsText?: string | null;
  /**
   * v1.2.1：编辑器活动上下文（VSCode 入口专属）。CLI/TUI 入口不传，injector 自然跳过。
   * 由 runtime 从 AgentRuntime.getWorkspaceActivity() 取，assembler 不知道来源。
   */
  workspaceActivity?: WorkspaceActivity | null;
  /**
   * v1.2.1：本轮注入时刻的 epoch ms——用于 render "just now / X min ago"。
   * 缺省 `Date.now()`，测试可以注入固定值以锁时间渲染。
   */
  workspaceActivityNow?: number;
  /**
   * v0.21：是否打印上下文裁剪 debug 日志。
   *
   * 由调用方从 config.runtime.contextDebug 传入；assembler 不再直接读 process.env。
   */
  contextDebug?: boolean;
}

/**
 * 组装一次模型调用的完整输入。
 *
 * 处理流程：
 * 1. 把 staticSystemPrompt 和 history 拼接成完整消息数组
 * 2. 调用 prepareForInference 做上下文裁剪
 * 3. 调用 injectTodoState 注入动态 todo 段
 * 4. 获取 tools.toLlmToolDefinitions()
 * 5. 返回 ModelInput（包含裁剪元信息，调用方可据此触发 UI 事件）
 */
export function assembleModelInput(
  options: AssembleModelInputOptions,
): ModelInput {
  /**
   * 记录本轮注入了哪些动态段，仅用于调试/诊断，不影响 messages 内容。
   *
   * 调用方（run-agent）可以通过 ModelInput.meta.injectedDynamicSections 知道：
   * - "todo"：本轮注入了待办清单
   * - "plan-mode"：本轮注入了 Plan Mode 只读约束
   *
   * 用途：debug 日志、TUI 状态展示、测试断言。
   */
  const injectedDynamicSections: string[] = [];

  // 1. 拼接 system prompt + 历史消息
  const fullMessages = [options.staticSystemPrompt, ...options.history];

  // 2. 上下文裁剪（根据 context window 大小决定是否丢弃早期历史）
  const contextResult = prepareForInference({
    messages: fullMessages,
    contextWindowSize: options.contextWindowSize,
    reserveForOutput: options.reserveForOutput,
  });

  // 详细 debug 日志（config.runtime.contextDebug=true 时打印）
  if (options.contextDebug) {
    console.log(
      `[context:debug] tokens=${contextResult.tokenCount}/${options.contextWindowSize} ` +
        `(before=${contextResult.tokenCountBeforeTrim}) ` +
        `strategy=${contextResult.strategy} ` +
        `wasTrimmed=${contextResult.wasTrimmed} ` +
        `messagesTrimmed=${contextResult.messagesTrimmed}`,
    );
  }

  // 3. 动态注入 todo state（追加一条 system 消息，提示当前待办清单）
  let messages = contextResult.messages;
  if (options.todos.length > 0) {
    messages = injectTodoState(messages, options.todos);
    injectedDynamicSections.push("todo");
  }

  // 3.5 v0.16.1：Plan Mode 下在末尾追加只读约束提示。
  // 放在 todo 之后，使其成为模型回答前看到的最后一条 system 消息；
  // 运行时 PermissionGate 的 plan 短路是安全网，prompt 是行为引导，二者配合。
  if (options.mode === "plan") {
    messages = injectPlanModeNotice(messages);
    injectedDynamicSections.push("plan-mode");
  }

  // 3.55 v1.2：workspace 诊断动态段（已由 runtime 异步构建）。放在 plan-mode 之后、MCP 之前，
  // 使其成为模型回答前靠近末尾的 system 提示；非空时记段。
  if (options.workspaceDiagnosticsText) {
    const before = messages;
    messages = injectWorkspaceDiagnostics(messages, options.workspaceDiagnosticsText);
    if (messages !== before) injectedDynamicSections.push("workspace-diagnostics");
  }

  // 3.58 v1.2.1：workspace_activity 动态段（VSCode 入口专属）。CLI/TUI 不传 workspaceActivity，
  // 字段为 null，injector 自动跳过。位置紧跟 workspace-diagnostics 之后、MCP 之前——
  // activity 是观察信号（不应被模型"为它做事"），与诊断信息同档。
  if (options.workspaceActivity) {
    const before = messages;
    messages = injectWorkspaceActivity(
      messages,
      options.workspaceActivity,
      options.workspaceActivityNow ?? Date.now(),
    );
    if (messages !== before) injectedDynamicSections.push("workspace-activity");
  }

  // 3.6 v1.0 MCP：计算本轮 MCP 注入。
  // mcpSource 结合自适应阈值决定：导出哪些 MCP 工具的完整 schema（effectiveLoaded），
  // 以及是否追加"延迟清单 + server instructions"尾消息。必须在裁剪之后、导出工具之前。
  let effectiveLoadedMcpTools: Set<string> | undefined;
  if (options.mcpSource) {
    const sessionLoaded = options.loadedMcpTools ?? new Set<string>();
    const { effectiveLoaded, injection } = options.mcpSource.buildInjection(sessionLoaded);
    effectiveLoadedMcpTools = effectiveLoaded;
    const before = messages;
    messages = injectMcpState(messages, injection);
    if (messages !== before) injectedDynamicSections.push("mcp");
  }

  // 4. 导出工具 schema
  // 非 deferred 工具始终导出；deferred（MCP）工具仅当名字在已加载集合中才导出。
  const llmTools: LlmToolDefinition[] = options.tools.toLlmToolDefinitions(effectiveLoadedMcpTools);

  // 5. 返回组装结果
  // meta.injectedDynamicSections 记录本轮注入了哪些动态段（"todo" / "plan-mode"），
  // 供 run-agent 调试日志、TUI 状态展示和测试断言使用，不影响 messages 内容。
  return {
    messages,
    tools: llmTools,
    meta: {
      wasTrimmed: contextResult.wasTrimmed,
      tokensBeforeTrim: contextResult.tokenCountBeforeTrim,
      tokensAfterTrim: contextResult.tokenCount,
      injectedDynamicSections,
      contextResult,
    },
  };
}

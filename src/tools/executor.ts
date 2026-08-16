import type { LlmToolCallContent, LlmToolResultContent } from "../llm/provider.js";
import { PermissionGate } from "../permissions/gate.js";
import type { PermissionDecision, PermissionPrompt } from "../permissions/types.js";
import type { PreparedToolAction, ToolContext, ToolExecutionContext, ToolResult } from "./types.js";
import { ToolRegistry } from "./registry.js";

/**
 * 工具执行器。
 *
 * ToolExecutor 是 harness 层对一次 tool call 的统一执行入口。
 *
 * 它位于 main loop 和具体工具之间，承担“调度 / 防护 / 包装”的职责：
 *
 * 1. 根据模型生成的 tool name 从 ToolRegistry 中找到对应工具。
 * 2. 对模型传入的 input 做最小运行时检查。
 * 3. 调用具体工具的 `tool.run(...)`。
 * 4. 捕获工具执行过程中的异常。
 * 5. 把工具内部的 ToolResult 包装成 LLM message 可回灌的 LlmToolResultContent。
 *
 * 这样 main loop 不需要知道每个工具如何执行，也不需要处理工具不存在、输入不合法、
 * 工具抛异常等细节。main loop 只需要拿到一个标准化的 tool_result content block，
 * 再把它追加到 LlmMessage[] 中回灌给模型。
 */
export class ToolExecutor {
  constructor(
    private readonly registry: ToolRegistry,
    readonly permissionGate: PermissionGate,
  ) {}

  /**
   * 执行一次模型请求的工具调用。
   *
   * 输入是 LLM 层的 `LlmToolCallContent`：它表示“模型想调用哪个工具，以及传了什么参数”。
   * 输出是 LLM 层的 `LlmToolResultContent`：它表示“harness 执行工具后的结果，可以回灌给模型”。
   *
   * 这里是工具系统的统一边界：无论工具是否存在、输入是否有效、执行是否抛错，
   * 都会被转换成一个明确的 tool_result，而不是让异常直接穿透到 main loop。
   */
  async execute(
    toolCall: LlmToolCallContent,
    context: ToolExecutionContext,
  ): Promise<LlmToolResultContent> {
    /**
     * 第一步：根据工具名查找内部可执行工具定义。
     *
     * 模型生成的 tool call 只包含 name / id / input。真正的执行函数、schema、只读元信息
     * 都存在 ToolRegistry 保存的 ToolDefinition 中。
     */
    const tool = this.registry.get(toolCall.name);

    if (!tool) {
      /**
       * 工具不存在时，不让 agent loop 崩溃，而是把错误作为 tool_result 回灌给模型。
       * 这样模型可以根据错误调整策略，例如停止调用不存在的工具。
       */
      return createToolResult(toolCall.id, {
        content: `Unknown tool: ${toolCall.name}`,
        isError: true,
      });
    }

    if (!isObjectInput(toolCall.input)) {
      /**
       * v0.2 只做最小输入检查：模型传入的 input 必须是普通对象。
       *
       * 具体字段校验目前由工具自己负责，例如 read_file 会检查 path 是否为非空字符串。
       * 后续引入 JSON Schema validator 或 Zod 后，这里可以升级为统一 schema 校验入口。
       */
      return createToolResult(toolCall.id, {
        content: `Invalid input for tool ${toolCall.name}: expected an object.`,
        isError: true,
      });
    }

    const decision = this.permissionGate.checkToolCall({
      toolName: toolCall.name,
      toolInput: toolCall.input,
      isReadOnly: tool.isReadOnly,
      // v1.0 MCP：把投影工具上的破坏性标记 / server id 透传给权限门做分类。
      destructive: tool.destructive,
      mcpServerId: tool.mcpServerId,
    });

    if (decision.behavior === "deny") {
      return createToolResult(toolCall.id, createPermissionDeniedResult(decision));
    }

    /**
     * v0.14：PermissionGate 允许工具进入执行流程后，再运行 beforeToolCall Hook。
     *
     * 这个顺序保证 Hook 只能收紧权限：策略已经 deny 的调用不会触发 Hook；Hook 返回允许
     * 也不能跳过后续 prepared-action 权限检查和用户确认。Hook 拒绝不是暂停等待，而是立即
     * 返回错误 tool_result，让模型根据理由调整方案。
     */
    const hookDecision = await context.hooks?.beforeToolCall({
      toolCall,
      isReadOnly: tool.isReadOnly,
    });

    if (hookDecision?.rejected) {
      return createToolResult(toolCall.id, createHookRejectedResult(toolCall.name, hookDecision.reason));
    }

    try {
      /**
       * 第二步：执行工具。
       *
       * 有 prepare 的工具走 two-phase 流程：先准备可确认动作，再由 ToolExecutor 统一处理
       * prepared-action 权限确认，最后才 commit 副作用。没有 prepare 的工具继续直接 run。
       */
      let result: ToolResult;

      if (tool.prepare) {
        /**
         * 有 prepare 的工具走 two-phase 流程。
         *
         * prepare 只生成可确认动作，例如 diff preview；真正的副作用封装在 preparedAction.commit 中，
         * 后续由 executePreparedToolAction 在权限允许或用户确认后调用。
         */
        result = await this.executePreparedToolAction(
          toolCall.name,
          await tool.prepare(toolCall.input, context.businessContext),
          context,
        );
      } else if (tool.run) {
        /**
         * 没有 prepare 的工具走 run-only 流程。
         *
         * 这类工具通常是只读工具，或者未来某些不需要 preview 的简单工具。如果权限策略要求
         * confirm，executeRunnableToolAction 会生成通用确认提示；否则直接调用 run。
         */
        result = await this.executeRunnableToolAction(toolCall.name, tool.run, toolCall.input, decision, context, {
          mcpServerId: tool.mcpServerId,
          destructive: tool.destructive,
        });
      } else {
        /**
         * ToolDefinition 至少应该实现 prepare 或 run 之一。
         *
         * 这里是运行时兜底，避免无效工具定义让 executor 崩溃。
         */
        result = createInvalidToolDefinitionResult(toolCall.name);
      }

      /**
       * 第三步：把工具内部结果包装成 LLM 可理解的 tool_result content block。
       */
      return createToolResult(toolCall.id, result);
    } catch (error) {
      /**
       * 工具执行出现异常时，同样转成错误 tool_result。
       *
       * 这能保证工具错误仍然进入模型上下文，让模型知道发生了什么，而不是让 Node 进程
       * 直接崩溃。后续权限系统、hook、telemetry 也可以在这个边界扩展。
       */
      return createToolResult(toolCall.id, {
        content: normalizeToolError(error),
        isError: true,
      });
    }
  }

  private async executeRunnableToolAction(
    toolName: string,
    run: (input: Record<string, unknown>, context: ToolContext) => Promise<ToolResult>,
    input: Record<string, unknown>,
    decision: PermissionDecision,
    context: ToolExecutionContext,
    mcpMeta: { mcpServerId?: string; destructive?: boolean } = {},
  ): Promise<ToolResult> {
    /**
     * run-only 工具没有 prepared action，因此如果权限决策要求 confirm，ToolExecutor 只能生成
     * 通用确认提示。只读工具默认 allow，不会走到这里；这里主要服务未来“无需 preview 但仍需确认”的工具。
     *
     * v1.0 MCP：MCP 投影工具走 run-only，确认时构造 mcp_confirm 卡片（带来源/参数/破坏性标记），
     * 并支持用户选择"本会话信任该 server"→ gate.trustMcpServerForSession。
     */
    if (decision.behavior === "confirm") {
      const isMcp = toolName.startsWith("mcp__") && mcpMeta.mcpServerId;
      const prompt: PermissionPrompt = isMcp
        ? {
            kind: "mcp_confirm",
            toolName,
            message: decision.message,
            mcpServerId: mcpMeta.mcpServerId,
            mcpDestructive: mcpMeta.destructive,
            mcpArguments: input,
          }
        : { toolName, message: decision.message };

      const approval = await context.requestPermission(prompt);

      if (approval.status === "rejected") {
        return createUserRejectedResult(toolName, decision);
      }
      // 用户选择"本会话信任该 server"：记入 gate，后续该 server 非破坏性工具直接放行。
      if (isMcp && approval.trustServerForSession && mcpMeta.mcpServerId) {
        this.permissionGate.trustMcpServerForSession(mcpMeta.mcpServerId);
      }
    }

    return run(input, context.businessContext);
  }

  private async executePreparedToolAction(
    toolName: string,
    preparedAction: PreparedToolAction,
    context: ToolExecutionContext,
  ): Promise<ToolResult> {
    /**
     * prepared action 已经包含 diff / command 等可确认材料。
     *
     * 这里再次交给 PermissionGate，是为了让 PermissionMode 作用于“准备好的副作用动作”：
     * 例如 acceptEdits 可以自动批准 edit_file/write_file，dontAsk 可以把 confirm 转成 deny。
     */
    const decision = this.permissionGate.checkPreparedAction(preparedAction.prompt);

    if (decision.behavior === "deny") {
      /** 策略直接拒绝时，不调用 commit，保证副作用不会发生。 */
      return createPermissionDeniedResult(decision);
    }

    if (decision.behavior === "confirm") {
      /**
       * 只有确实需要用户确认时，才通过执行上下文里的 requestPermission 进入入口交互层。
       * CLI / TUI / IDE 可以用不同方式展示 preparedAction.prompt。
       */
      const approval = await context.requestPermission(preparedAction.prompt);

      if (approval.status === "rejected") {
        /** 用户拒绝同样不能调用 commit，并且要把拒绝结果作为 tool_result 回灌给模型。 */
        return createUserRejectedResult(toolName, decision);
      }
    }

    /**
     * 只有 allow 或用户确认 approved 后，才真正提交副作用。
     *
     * commit 内部仍应保留必要的安全检查，例如文件编辑工具的二次 staleness check。
     */
    return preparedAction.commit();
  }
}

/**
 * 把工具内部结果包装成 LLM message 可用的 tool_result content block。
 *
 * ToolResult 属于工具层，只描述工具自身执行后的结果；LlmToolResultContent 属于 LLM
 * message 层，必须额外包含 toolCallId，告诉模型这个结果对应哪一次 tool call。
 */
function createPermissionDeniedResult(decision: PermissionDecision): ToolResult {
  return {
    content: decision.behavior === "deny" ? decision.message : "Permission denied.",
    isError: true,
    metadata: {
      permission: {
        behavior: "deny",
        decisionReason: decision.decisionReason,
      },
    },
  };
}

function createUserRejectedResult(toolName: string, decision: PermissionDecision): ToolResult {
  return {
    content: `User rejected ${toolName}.`,
    isError: true,
    metadata: {
      permission: {
        behavior: "deny",
        decisionReason: decision.behavior === "confirm" ? "user_rejected" : decision.decisionReason,
      },
    },
  };
}

/** beforeToolCall Hook 拒绝后生成可回灌模型的标准工具错误。 */
function createHookRejectedResult(toolName: string, reason?: string): ToolResult {
  const detail = reason?.trim() || "A configured beforeToolCall hook rejected this action.";
  return {
    content: `Hook rejected ${toolName}: ${detail}`,
    isError: true,
    metadata: {
      hook: {
        event: "beforeToolCall",
        rejected: true,
      },
      permission: {
        behavior: "deny",
        decisionReason: "hook_rejected",
      },
    },
  };
}

function createInvalidToolDefinitionResult(toolName: string): ToolResult {
  return {
    content: `Invalid tool definition for ${toolName}: expected run or prepare.`,
    isError: true,
  };
}

function createToolResult(
  toolCallId: string,
  result: ToolResult,
): LlmToolResultContent {
  return {
    type: "tool_result",
    toolCallId,
    content: result.content,
    isError: result.isError,
    metadata: result.metadata,
  };
}

/**
 * v0.2 的最小输入检查。
 *
 * 完整 JSON Schema 校验会在后续阶段增强。当前先确保模型传入的是普通对象，避免
 * 工具实现收到字符串、数组或 null 后直接崩溃。
 *
 * 为什么不允许数组？因为当前工具输入 schema 都是 object 形态，例如：
 * `{ "path": "README.md" }`。数组虽然在 JS 里也是 object，但不符合工具参数语义。
 */
function isObjectInput(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

/**
 * 将工具执行过程中的未知异常转成可读错误文本。
 *
 * TypeScript 的 catch 值是 unknown：它可能是 Error，也可能是字符串、数字或任意对象。
 * 统一转成 string 后，ToolExecutor 就能稳定地把异常写进错误 tool_result。
 */
function normalizeToolError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

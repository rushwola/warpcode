/** 权限系统的基础行为类型。 */
export type PermissionBehavior = "allow" | "confirm" | "deny";

/**
 * bash 命令风险等级。
 *
 * 定义在 tools 域（[bash-risk.ts](../tools/bash-risk.ts)），因为它描述的是“一条 bash 命令的
 * 风险类别”，属于命令领域概念；权限系统只是消费者。这里 re-export 仅为 PermissionPrompt 等
 * 引用方便。
 */
export type { BashRiskLevel } from "../tools/bash-risk.js";
import type { BashRiskLevel } from "../tools/bash-risk.js";

/**
 * 当前 session 的权限工作模式。
 *
 * PermissionMode 只影响“普通确认”如何被处理，不应绕过 workspace path safety 等硬安全边界。
 */
export type PermissionMode =
  /** 默认交互模式：只读工具直接允许，有副作用操作通常需要用户确认。 */
  | "default"
  /** 非交互模式：不能询问用户，原本需要 confirm 的操作会转为 deny。 */
  | "dontAsk"
  /** 自动接受文件编辑确认：edit_file / write_file 可跳过确认，但不能绕过硬安全检查。 */
  | "acceptEdits"
  /** YOLO 类模式：普通确认可自动放行，但仍不能绕过 workspace / 敏感路径等硬安全边界。 */
  | "bypassPermissions"
  /**
   * v0.16.1 Plan Mode（只读规划）：所有非只读工具在权限检查链最前端被短路拒绝，
   * 只有 read_file / list_files / glob / grep / update_todo 等只读工具可执行。
   * 模型通过 exit_plan_mode 提交计划、经用户批准后才会恢复到进入 plan 之前的模式。
   *
   * Plan Mode 与 acceptEdits / bypassPermissions 是同一层面的“当前权限模式”，
   * 不是独立的 AgentMode——用户在同一个模式切换器里循环切换。
   */
  | "plan";

export type PermissionRule = {
  /** 工具名，例如 read_file、edit_file、write_file、bash。 */
  tool: string;
  /** 命中规则后的基础权限行为。 */
  behavior: PermissionBehavior;
  /** v0.5 先预留更细粒度匹配字段，后续可用于 bash command 或 path 匹配。 */
  pattern?: string;
  /**
   * v1.2.2：reference 目录白名单（绝对路径 glob）。
   *
   * 仅对读类工具（read_file / list_files / grep 等）生效；写类工具的硬 deny 由
   * PermissionGate.checkReferenceViolation() 在 dangerous/rule 短路之前独立判断，
   * **不走 rule 路径**——reference 写是硬安全边界（与 dangerous bash 同级），
   * 任何 PermissionMode（包括 bypassPermissions）都不能把它降级为 allow。
   *
   * 此字段供用户配置；ReferenceService 在 attach 时按 attached refs 动态注入默认 allow。
   */
  externalDirectory?: string[];
};

export type PermissionModeConfig = {
  /** 当前模式下额外配置的权限规则；会优先于内置默认规则匹配。 */
  rules?: PermissionRule[];
};

/**
 * `.warpcode/config.json` 配置文件中 permissions 字段的类型定义。
 *
 * 对应配置文件结构：
 * ```json
 * {
 *   "permissions": {
 *     "defaultMode": "default",
 *     "modes": {
 *       "default": { "rules": [...] },
 *       "acceptEdits": { "rules": [...] }
 *     }
 *   }
 * }
 * ```
 *
 * 加载逻辑见 {@link loadPermissionPolicy}。
 */
export type PermissionConfig = {
  /** 项目默认权限模式；未来可以被 CLI 参数或 session 命令覆盖。 */
  defaultMode?: PermissionMode;
  /** 按模式分组的规则配置；运行时选择哪个 mode，就只加载该 mode 下的 rules。 */
  modes?: Partial<Record<PermissionMode, PermissionModeConfig>>;
};

/**
 * 运行时规则的来源。
 *
 * - `config`：来自用户在 `.warpcode/config.json` 中为当前 mode 配置的规则。
 * - `default`：来自 Warpcode 内置默认策略的兜底规则。
 */
export type PermissionRuleSource = "config" | "default";

export type ResolvedPermissionRule = PermissionRule & {
  /** 规则来源：用户配置文件，或 Warpcode 内置默认策略。 */
  source: PermissionRuleSource;
  /** 如果规则来自配置文件，记录它属于哪个 PermissionMode 分组。 */
  sourceMode?: PermissionMode;
};

export type PermissionPolicy = {
  /** 当前 session 实际生效的权限模式，用来解释 rules 产生的基础行为。 */
  mode: PermissionMode;
  /**
   * 当前 mode 生效的运行时规则列表。
   *
   * 与配置文件中的 PermissionRule 不同，这里使用 ResolvedPermissionRule 保留 source/sourceMode，
   * 让 PermissionGate 能区分“默认规则”和“当前 mode 下用户显式配置的规则”。
   */
  rules: ResolvedPermissionRule[];
};

/**
 * PermissionGate 对一次具体工具调用计算出的最终决策。
 *
 * 它不是配置规则本身，而是 ToolCall + PermissionPolicy + PermissionMode 组合后的运行时结果。
 */
export type PermissionDecision =
  | {
      /** 允许直接执行工具。 */
      behavior: "allow";
      /** 机器可读原因码，用于 metadata、session log 和测试断言。 */
      decisionReason: string;
    }
  | {
      /** 需要用户确认后才能继续。 */
      behavior: "confirm";
      /** 展示给用户或回灌给模型的可读说明。 */
      message: string;
      /** 机器可读原因码，用于 metadata、session log 和测试断言。 */
      decisionReason: string;
    }
  | {
      /** 直接拒绝，不执行工具。 */
      behavior: "deny";
      /** 展示给用户或作为拒绝类 tool_result.content 的可读说明。 */
      message: string;
      /** 机器可读原因码，用于 metadata、session log 和测试断言。 */
      decisionReason: string;
    };

export type PermissionCheckInput = {
  /** 模型请求调用的工具名。 */
  toolName: string;
  /** 模型传入的工具参数，供权限系统做路径、命令等细粒度判断。 */
  toolInput: Record<string, unknown>;
  /** ToolDefinition 上声明的只读标记；没有明确规则时只读工具通常默认 allow。 */
  isReadOnly: boolean;
  /**
   * v1.0 MCP：server 标注的破坏性工具（destructiveHint）。
   * 命中时强制确认，dontAsk 下拒绝，且不被 bypassPermissions 静默放行。
   */
  destructive?: boolean;
  /** v1.0 MCP：工具所属 server id（仅 MCP 工具存在），用于会话级 server 放行。 */
  mcpServerId?: string;
};

export type PermissionPrompt = {
  /**
   * 权限提示类别。
   *
   * `tool` 是普通工具确认；`hook_trust` 表示是否信任当前项目配置的自动命令；
   * `mcp_confirm` 是 MCP 工具调用确认（卡片展示 server/参数，destructive 红警）；
   * `mcp_trust` 是 MCP server 首次连接的信任审批（spec §5.2）。
   * 字段可选以保持既有调用兼容，缺省按 tool 处理。
   */
  kind?: "tool" | "hook_trust" | "mcp_confirm" | "mcp_trust";
  /** 请求权限的工具名，例如 edit_file、write_file、bash。 */
  toolName: string;
  /** 展示给用户的确认说明，也可作为拒绝类 tool_result.content 的基础文案。 */
  message: string;
  /** 关联的 workspace 相对路径；文件编辑类权限请求通常会提供。 */
  path?: string;
  /** 文件编辑类工具的 diff preview。 */
  diff?: string;
  /** bash 类工具的命令预览。 */
  command?: string;
  /** web_search 工具的搜索查询预览。 */
  query?: string;
  /** web_fetch 工具的目标 URL 预览。 */
  url?: string;
  /** v0.6.2：bash 命令的风险等级，供 CLI 展示和 session log 记录；非 bash 工具留空。 */
  riskLevel?: BashRiskLevel;
  /**
   * v1.0 MCP：工具所属 server id / 传输方式 / 是否破坏性 / 调用参数预览，
   * 供 mcp_confirm 卡片渲染来源徽标和红警。
   */
  mcpServerId?: string;
  mcpTransport?: "stdio" | "http";
  mcpDestructive?: boolean;
  mcpArguments?: Record<string, unknown>;

  /**
   * v0.16.1 Plan Mode：exit_plan_mode 提交的计划摘要全文。
   *
   * 计划内容完全通过工具参数传递（随对话历史持久化），不写磁盘文件。
   * UI 层据此渲染“📋 Plan to Implement”审批卡片。
   */
  plan?: string;
  /**
   * v0.16.1 Plan Mode：exit_plan_mode 提交计划时携带的结构化 Todo 步骤。
   *
   * 这里使用与 SessionTodoItem 一致的中立内联结构（content/status/activeForm），
   * 而不是从 todo/ 模块导入，避免 permissions 层反向依赖业务模块。
   */
  todos?: Array<{
    content: string;
    status: "pending" | "in_progress" | "completed";
    activeForm: string;
  }>;
};

export type PermissionPromptResult = {
  /** 用户对本次权限请求的选择；approved 才允许继续提交副作用。 */
  status: "approved" | "rejected";
  /**
   * v1.0 MCP：用户在 mcp_confirm 卡片选择"本会话信任该 server 全部工具"时置位。
   * ToolExecutor 据此调用 gate.trustMcpServerForSession，后续非破坏性工具不再确认。
   */
  trustServerForSession?: boolean;
};

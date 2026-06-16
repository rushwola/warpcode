import type {
  PermissionBehavior,
  PermissionCheckInput,
  PermissionDecision,
  PermissionMode,
  PermissionPolicy,
  PermissionPrompt,
  ResolvedPermissionRule,
} from "./types.js";

/**
 * acceptEdits 模式只自动接受文件编辑类工具。
 *
 * bash、网络、MCP 等其他有副作用工具不应因为 acceptEdits 被自动放行。
 */
const EDIT_TOOLS = new Set(["edit_file", "write_file"]);

/**
 * 统一权限门控。
 *
 * PermissionGate 实现**两阶段权限检查**：
 *
 * 1. **checkToolCall** - 工具调用级检查。执行工具之前，只根据工具名、只读标记和策略做快速决策。
 *    可以早期拦截明显不允许的工具，避免浪费资源生成 preview。
 *
 * 2. **checkPreparedAction** - 副作用动作级检查。工具 prepare 完成后，拿到 diff / path / command
 *    等具体信息，做出更精确的决策。这才是真正需要用户确认的地方。
 *
 * PermissionGate 只负责把工具调用和权限策略转换成 PermissionDecision，不执行工具，
 * 也不直接询问用户。ToolExecutor / 工具层会根据 decision 决定下一步。
 *
 * ```
 * 模型 tool_call
 *      ↓
 * checkToolCall ─ deny → 直接拒绝
 *      ↓ allow/confirm
 * 工具 prepare（生成 diff / 计算风险）
 *      ↓
 * checkPreparedAction ─ deny → 拒绝
 *                      ─ confirm → 询问用户
 *                      ─ allow → 执行副作用
 * ```
 */
export class PermissionGate {
  constructor(private readonly policy: PermissionPolicy) {}

  /**
   * 检查一次工具调用是否允许进入执行流程。
   *
   * 这个阶段还没有运行工具，也还没有生成 diff / command preview；它只能根据工具名、输入、
   * 工具只读标记和权限策略做“工具调用级”决策。
   */
  checkToolCall(input: PermissionCheckInput): PermissionDecision {
    /**
     * 先查找显式规则。
     *
     * 如果配置中已经声明某个工具应该 allow / confirm / deny，就优先使用配置规则。
     */
    const rule = findMatchingRule(this.policy.rules, input.toolName);

    /**
     * 如果没有显式规则，则用工具只读标记作为兜底：只读工具默认 allow，非只读工具默认 confirm。
     */
    const baseBehavior = rule?.behavior ?? (input.isReadOnly ? "allow" : "confirm");

    /** 当前 PermissionMode 会进一步解释基础行为，例如 dontAsk 会把 confirm 转成 deny。 */
    const behavior = applyMode({
      behavior: baseBehavior,
      mode: this.policy.mode,
      toolName: input.toolName,
      rule,
    });

    return createDecision({ behavior, toolName: input.toolName, phase: "tool_call" });
  }

  /**
   * 检查已经准备好的副作用动作是否允许提交。
   *
   * edit_file / write_file 会先 prepare 出 diff preview，然后 ToolExecutor 用这个方法决定是否
   * 直接 allow、询问用户，或者 deny。
   */
  checkPreparedAction(prompt: PermissionPrompt): PermissionDecision {
    /** prepared action 仍然按工具名匹配策略；后续可以扩展为根据 path / command 细分规则。 */
    const rule = findMatchingRule(this.policy.rules, prompt.toolName);
    const baseBehavior = rule?.behavior ?? "confirm";
    const behavior = applyMode({
      behavior: baseBehavior,
      mode: this.policy.mode,
      toolName: prompt.toolName,
      rule,
    });

    return createDecision({
      behavior,
      toolName: prompt.toolName,
      phase: "prepared_action",
      message: prompt.message,
    });
  }
}

function findMatchingRule(rules: ResolvedPermissionRule[], toolName: string): ResolvedPermissionRule | undefined {
  /**
   * v0.5 先只按 tool 名匹配，保持规则系统简单可测。
   *
   * PermissionRule.pattern 已预留给后续 path / bash command 级别的细粒度匹配。
   */
  return rules.find((rule) => rule.tool === toolName);
}

function applyMode(input: {
  behavior: PermissionBehavior;
  mode: PermissionMode;
  toolName: string;
  rule?: ResolvedPermissionRule;
}): PermissionBehavior {
  /** deny 表示硬拒绝，任何模式都不应该把它改成 allow。 */
  if (input.behavior === "deny") {
    return "deny";
  }

  /** dontAsk 模式不能询问用户，因此需要确认的操作会变成拒绝。 */
  if (input.mode === "dontAsk" && input.behavior === "confirm") {
    return "deny";
  }

  /**
   * 如果用户在当前 mode 下显式配置了规则，应优先尊重这条规则。
   *
   * 例如 bypassPermissions 模式下用户明确配置 edit_file=confirm，表示即使在 YOLO 模式下
   * 这个工具仍要确认，不能再被 bypassPermissions 自动改成 allow。
   */
  if (input.rule?.source === "config" && input.rule.sourceMode === input.mode) {
    return input.behavior;
  }

  /** acceptEdits 只自动接受文件编辑确认，不影响 bash 等其他工具。 */
  if (input.mode === "acceptEdits" && input.behavior === "confirm" && EDIT_TOOLS.has(input.toolName)) {
    return "allow";
  }

  /** bypassPermissions 是 YOLO 类模式，普通确认直接放行，但仍不覆盖 deny。 */
  if (input.mode === "bypassPermissions" && input.behavior === "confirm") {
    return "allow";
  }

  return input.behavior;
}

function createDecision(input: {
  behavior: PermissionBehavior;
  toolName: string;
  phase: "tool_call" | "prepared_action";
  message?: string;
}): PermissionDecision {
  /**
   * 把基础 behavior 转换成结构化 PermissionDecision。
   *
   * decisionReason 使用 phase 前缀区分“工具调用级决策”和“prepared action 决策”，方便测试、
   * session log 和后续 UI 调试。
   */
  switch (input.behavior) {
    case "allow":
      return {
        behavior: "allow",
        decisionReason: `${input.phase}_allowed`,
      };

    case "confirm":
      return {
        behavior: "confirm",
        /** prepared action 通常会自带更具体的 message，例如 Approve edit to README.md? */
        message: input.message ?? `Approve ${input.toolName}?`,
        decisionReason: `${input.phase}_requires_confirmation`,
      };

    case "deny":
      return {
        behavior: "deny",
        /** deny 的 message 会作为拒绝类 tool_result.content 回灌给模型。 */
        message: input.message ?? `Permission denied for ${input.toolName}.`,
        decisionReason: `${input.phase}_denied`,
      };
  }
}

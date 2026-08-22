import { classifyBashCommand, isGitDestructiveCommand, type BashRiskLevel } from "../tools/bash-risk.js";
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
  /**
   * 当前生效的权限模式。
   *
   * 策略对象 policy 在构造时传入，其 mode 是初始值；运行时可通过 setMode / 模式切换工具
   * （enter_plan_mode、/plan 等）改变，因此这里复制到可变字段，而不是直接 mutate policy。
   */
  private mode: PermissionMode;

  /**
   * 进入 Plan Mode 之前用户所处的模式。
   *
   * Plan Mode 是“收窄权限”的临时态：用户可能从 default 进入，也可能从 acceptEdits 进入。
   * 退出（计划被批准）时必须恢复到原来的模式，而不是写死回 default。
   */
  private prePlanMode: PermissionMode | null = null;

  /**
   * v1.0 MCP：本会话内被"信任该 server 全部工具"放行的 server id 集合（内存态，不落盘）。
   *
   * 用户在 MCP 工具确认卡片里选"本次会话允许该 server 的所有工具"后加入；新会话清空。
   * 它只跳过**确认**，不跳过硬安全护栏（destructive 工具仍强制确认，见 checkToolCall）。
   */
  private readonly trustedMcpServers = new Set<string>();

  /**
   * v1.2.2 reference 目录 allowlist：absoluteDir 集合。
   *
   * 由 ReferenceNavigationService.attach() 在每次 attach 时设置；detach 时清空。
   * checkReferenceViolation() 用它做 containment 检查，命中 reference 的写操作直接 deny。
   *
   * 这是与 dangerous bash 同级的硬安全边界——任何 PermissionMode（包括 bypassPermissions）
   * 都不能把它降级为 allow（实现见 checkReferenceViolation：在 rule/mode 之前 return deny）。
   */
  private externalDirectoryAllowlist: ReadonlySet<string> = new Set();

  constructor(private readonly policy: PermissionPolicy) {
    this.mode = policy.mode;
  }

  /**
   * v1.0 MCP：把某个 MCP server 加入本会话信任集合。
   *
   * 由入口层在用户对 mcp_confirm 提示选择"信任整个 server"后调用。只影响当前会话，
   * 不写磁盘，与跨会话的 server 信任（mcp-trust.json 控制是否连接）是两层不同的东西。
   */
  trustMcpServerForSession(serverId: string): void {
    this.trustedMcpServers.add(serverId);
  }

  /** 本会话是否已信任该 server 的全部非破坏性工具。 */
  isMcpServerTrustedForSession(serverId: string): boolean {
    return this.trustedMcpServers.has(serverId);
  }

  /** 当前 Runtime 的权限模式，供 Hook 信任门、agent loop 等判断当前状态。 */
  getMode(): PermissionMode {
    return this.mode;
  }

  /**
   * v1.2.2：设置 reference 目录白名单（绝对路径集合）。
   *
   * ReferenceNavigationService.attach() 在每次 attach 时调用；detach 时清空。
   * 任何命中 reference 路径的写操作会被 checkReferenceViolation() 直接 deny，
   * 不受 PermissionMode 影响。
   */
  setExternalDirectoryAllowlist(allowlist: ReadonlySet<string>): void {
    this.externalDirectoryAllowlist = allowlist;
  }

  /**
   * 运行时切换权限模式（供 /plan、/normal 斜杠命令和 enter_plan_mode 工具调用）。
   *
   * 切到 plan 时记住之前的模式，供批准计划后恢复。从 plan 切到其他模式（例如 /normal 强制退出）
   * 时清空 prePlanMode，避免下次进入 plan 时恢复到陈旧状态。
   */
  setMode(mode: PermissionMode): void {
    if (mode === "plan" && this.mode !== "plan") {
      this.prePlanMode = this.mode;
    } else if (mode !== "plan") {
      this.prePlanMode = null;
    }
    this.mode = mode;
  }

  /**
   * 计划被批准后恢复进入 Plan Mode 之前的模式。
   *
   * 返回恢复后的模式，供调用方写 session log / 发射 modeChanged 事件。
   * 如果因为异常没有记录到前置模式，兜底恢复到 default。
   */
  restorePrePlanMode(): PermissionMode {
    const restored = this.prePlanMode ?? "default";
    this.prePlanMode = null;
    this.mode = restored;
    return restored;
  }

  /**
   * 检查一次工具调用是否允许进入执行流程。
   *
   * 这个阶段还没有运行工具，也还没有生成 diff / command preview；它只能根据工具名、输入、
   * 工具只读标记和权限策略做“工具调用级”决策。
   */
  checkToolCall(input: PermissionCheckInput): PermissionDecision {
    /**
     * v1.2.2 reference 硬 deny（与 dangerous bash 同级）。
     *
     * 命中 reference 目录的写操作（edit_file / write_file / bash 落 reference 路径）
     * 直接 deny，不走 rule / mode——任何 PermissionMode（包括 bypassPermissions）都不能
     * 把它降级为 allow。这是 reference 是只读源的硬约束。
     *
     * 放在 dangerous bash 之后：reference 写是"合法但被 reference 政策禁止"，与 dangerous
     * 的"绝对不能执行"语义不同；放在 read_only bash 之前避免误放行。
     */
    const referenceViolation = checkReferenceViolation(input.toolName, input.toolInput, this.externalDirectoryAllowlist);
    if (referenceViolation) {
      return referenceViolation;
    }

    /**
     * bash 命令先做风险分类的早期短路。
     *
     * dangerous 命令（rm -rf /、sudo、dd、git push --force 等）在进入 prepare/commit
     * 之前就直接拒绝，连 preview 都不生成。这是硬安全边界：放在 rule / mode 之前，
     * 任何 PermissionMode（包括 bypassPermissions）都无法把它降级为 allow。
     */
    const dangerous = checkDangerousBash(input.toolName, readCommand(input.toolInput));
    if (dangerous) {
      return dangerous;
    }

    /**
     * v0.10：只读 bash 命令自动放行。
     *
     * git status / git diff / ls / pwd / gh pr list 这类纯查询命令不产生任何副作用，
     * 默认 confirm 会严重打断模型的探索流程（每次看状态都要用户点一次）。
     * 这里在 rule / mode 之前直接 allow，和 isReadOnly 工具的默认行为对齐。
     */
    const readOnlyBash = checkReadOnlyBash(input.toolName, readCommand(input.toolInput));
    if (readOnlyBash) {
      return readOnlyBash;
    }

    /**
     * v0.16.1 Plan Mode 早期短路：非只读工具直接拒绝。
     *
     * 放在 dangerous bash 短路之后、rule/mode 处理之前，和 dangerous bash 同级——
     * 任何模式切换逻辑（applyMode）都无法把它降级为 allow。只读工具（read_file、
     * list_files、glob、grep、update_todo、enter_plan_mode、exit_plan_mode）以及
     * 上面已放行的只读 bash 命令不受影响，保证模型仍能自由探索。
     *
     * exit_plan_mode 本身是只读工具，这里不会被拦；它在 checkPreparedAction 阶段
     * 走正常 confirm，触发用户审批。
     */
    if (this.mode === "plan" && !input.isReadOnly) {
      return {
        behavior: "deny",
        message:
          "Plan Mode is active. You may only use read-only tools to explore and plan. " +
          "Call exit_plan_mode to submit your plan for approval before making any changes.",
        decisionReason: "tool_call_denied_plan_mode",
      };
    }

    /**
     * 先查找显式规则。
     *
     * 如果配置中已经声明某个工具应该 allow / confirm / deny，就优先使用配置规则。
     * v1.0：规则匹配支持单层通配（`mcp__github__*` 匹配该 server 下所有工具，但不跨 `__`）。
     */
    const rule = findMatchingRule(this.policy.rules, input.toolName);

    /**
     * v1.0 MCP：破坏性工具的硬安全地板。
     *
     * destructiveHint 的 MCP 工具（删数据、发不可逆外部动作）始终强制确认——即使用户配了
     * allow 规则或处于 bypassPermissions，也不静默放行（显式 deny 仍优先）。dontAsk 无法
     * 询问，直接拒绝。这与 write_memory / dangerous bash 同属"任何模式都不能跳过"的护栏。
     */
    if (isMcpTool(input.toolName) && input.destructive) {
      if (rule?.behavior === "deny" || this.mode === "dontAsk") {
        return {
          behavior: "deny",
          message:
            "Destructive MCP tool requires user confirmation and cannot run without it.",
          decisionReason: "tool_call_denied_mcp_destructive",
        };
      }
      return {
        behavior: "confirm",
        message: `MCP tool "${input.toolName}" is marked destructive and may make irreversible changes.`,
        decisionReason: "tool_call_requires_confirmation_mcp_destructive",
      };
    }

    /**
     * v1.0 MCP：本会话已信任整个 server 的非破坏性工具，直接放行。
     *
     * 这是用户在确认卡片里显式选择"本会话信任该 server"后的降级路径，作用域仅限当前
     * Runtime 实例（内存态）；destructive 工具在上一块已被强制确认，到不了这里。
     */
    if (
      isMcpTool(input.toolName) &&
      input.mcpServerId &&
      this.trustedMcpServers.has(input.mcpServerId)
    ) {
      return {
        behavior: "allow",
        decisionReason: "tool_call_allowed_mcp_server_session_trust",
      };
    }

    /**
     * 如果没有显式规则，则用工具只读标记作为兜底：只读工具默认 allow，非只读工具默认 confirm。
     *
     * v1.0 MCP：readOnlyHint 的 MCP 工具在 default 模式下随只读工具默认 allow（探索零摩擦）；
     * 非只读 MCP 工具默认 confirm。显式规则可覆盖这一兜底。
     */
    const baseBehavior = rule?.behavior ?? (input.isReadOnly ? "allow" : "confirm");

    /** 当前 PermissionMode 会进一步解释基础行为，例如 dontAsk 会把 confirm 转成 deny。 */
    const behavior = applyMode({
      behavior: baseBehavior,
      mode: this.mode,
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
    /**
     * v0.12：write_memory 是跨会话持久化写入，任何模式都不能静默放行。
     *
     * - dontAsk 无法询问用户，所以直接 deny；
     * - default / acceptEdits / bypassPermissions 均强制 confirm；
     * - 在普通 rule/mode 处理之前短路，防止 bypassPermissions 将其降级为 allow。
     */
    if (prompt.toolName === "write_memory") {
      if (this.mode === "dontAsk") {
        return {
          behavior: "deny",
          message:
            "Memory write requires user confirmation and cannot run in dontAsk mode.",
          decisionReason: "prepared_action_denied_write_memory_dontask",
        };
      }

      return {
        behavior: "confirm",
        message: prompt.message,
        decisionReason: "prepared_action_requires_confirmation_write_memory",
      };
    }

    /**
     * v0.16.1 Plan Mode 下，只有 exit_plan_mode 能进入 prepared 确认流程。
     *
     * 这是 checkToolCall 阶段 plan 短路的双重保险：正常情况下非只读工具在工具调用级
     * 就已被拒绝，走不到这里；但对于未来可能新增的 isReadOnly=true 却实现了 prepare 的工具，
     * 这里确保除了提交计划本身，Plan Mode 不允许任何带副作用的 prepared action 被确认。
     * exit_plan_mode 落到下面的正常流程，最终得到 confirm 决策触发用户审批。
     */
    if (this.mode === "plan" && prompt.toolName !== "exit_plan_mode") {
      return {
        behavior: "deny",
        message:
          "Plan Mode is active. Only read-only tools are allowed. " +
          "Call exit_plan_mode to submit your plan for approval before making changes.",
        decisionReason: "prepared_action_denied_plan_mode",
      };
    }

    /**
     * bash 命令在 prepared 阶段再做一次风险处置。
     *
     * - dangerous → deny（与 checkToolCall 对齐，双重保险）。
     * - network_or_external → 更严格：dontAsk 下直接 deny，否则强制 confirm，
     *   且不被 bypassPermissions 自动放行——避免模型借 bash 偷偷联网。
     */
    const riskOverride = checkBashRisk(prompt.toolName, prompt.command, this.mode);
    if (riskOverride) {
      return riskOverride;
    }

    /** prepared action 仍然按工具名匹配策略；后续可以扩展为根据 path / command 细分规则。 */
    const rule = findMatchingRule(this.policy.rules, prompt.toolName);
    const baseBehavior = rule?.behavior ?? "confirm";
    const behavior = applyMode({
      behavior: baseBehavior,
      mode: this.mode,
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

/** 从工具输入里安全取出 command 字段（仅 bash 用）。 */
function readCommand(toolInput: Record<string, unknown>): string | undefined {
  return typeof toolInput.command === "string" ? toolInput.command : undefined;
}

/**
 * v1.2.2 reference 写硬 deny 早期短路。
 *
 * 检查三种写工具：
 * - edit_file / write_file：toolInput.path 命中 reference absDir → deny
 * - bash：命令中提到 reference 路径 → deny（用 grep 在 command 里搜 reference absDir）
 *
 * 任何 PermissionMode 都无法降级（直接在 rule/mode 之前 return deny decision）。
 * 读类工具不受影响（read_file / grep 等走默认 allow 路径）。
 */
function checkReferenceViolation(
  toolName: string,
  toolInput: Record<string, unknown>,
  allowlist: ReadonlySet<string>,
): PermissionDecision | undefined {
  if (allowlist.size === 0) return undefined;

  if (toolName === "edit_file" || toolName === "write_file") {
    const path = readPath(toolInput);
    if (path === undefined) return undefined;
    const ref = findContainingReference(path, allowlist);
    if (ref === null) return undefined;
    return {
      behavior: "deny",
      message: `Writes to reference '${ref}' are blocked; references are read-only. ` +
        `Read it via read_file("@${ref}/...") or remove the reference from warpcode.jsonc.`,
      decisionReason: "tool_call_denied_external_directory_write",
    };
  }

  if (toolName === "bash") {
    const command = readCommand(toolInput);
    if (command === undefined) return undefined;
    const ref = findReferenceInCommand(command, allowlist);
    if (ref === null) return undefined;
    return {
      behavior: "deny",
      message: `Bash command targets reference '${ref}' which is read-only. ` +
        `Remove the reference from warpcode.jsonc or copy its contents into the workspace.`,
      decisionReason: "tool_call_denied_external_directory_write_bash",
    };
  }

  return undefined;
}

/** 安全取出 toolInput.path 字段。 */
function readPath(toolInput: Record<string, unknown>): string | undefined {
  return typeof toolInput.path === "string" ? toolInput.path : undefined;
}

/** 判断 path 是否落在 reference absDir 范围内（containment 检查）。 */
function findContainingReference(path: string, allowlist: ReadonlySet<string>): string | null {
  // exact match 先
  if (allowlist.has(path)) return basenameOf(path) ?? path;
  // containment
  for (const refAbs of allowlist) {
    if (refAbs === "") continue;
    if (path === refAbs || path.startsWith(refAbs + "/")) {
      return basenameOf(refAbs) ?? refAbs;
    }
  }
  return null;
}

/** 简单提取 reference name（取 refAbsDir 最后一段；git reference 路径形如 ~/.warpcode/repos/host/org/repo@main，name 是仓库目录名）。 */
function basenameOf(refAbsDir: string): string | null {
  // 路径形如 /home/user/.warpcode/repos/github.com/org/repo@main
  // name 我们取 "repo@main" 这部分；UI 显示时可截
  const parts = refAbsDir.split(/[/\\]/);
  return parts[parts.length - 1] ?? null;
}

/** 在 bash command 中搜 reference 路径（任一 allowlist 命中即返回该 reference name）。 */
function findReferenceInCommand(command: string, allowlist: ReadonlySet<string>): string | null {
  for (const refAbs of allowlist) {
    if (refAbs === "") continue;
    if (command.includes(refAbs)) {
      return basenameOf(refAbs) ?? refAbs;
    }
  }
  return null;
}

/**
 * tool_call 阶段的 dangerous 早期短路。
 *
 * 只针对 bash。命中 dangerous 返回 deny；否则返回 undefined 走正常流程。
 */
function checkDangerousBash(toolName: string, command: string | undefined): PermissionDecision | undefined {
  if (toolName !== "bash" || command === undefined) {
    return undefined;
  }

  if (classifyBashCommand(command) === "dangerous") {
    return {
      behavior: "deny",
      message: "Command denied: classified as a dangerous, potentially irreversible operation.",
      decisionReason: "tool_call_denied_dangerous",
    };
  }

  return undefined;
}

/**
 * tool_call 阶段的 read_only bash 自动放行。
 *
 * v0.10 新增：只读 bash 命令（git status / git diff / ls / pwd / gh pr list 等）
 * 不产生任何副作用，默认 confirm 会打断模型探索流程，这里直接 allow。
 * 放在 dangerous 检查之后、rule 匹配之前，避免被用户配置的 bash=confirm 规则覆盖——
 * 只读命令零摩擦是 v0.10 的核心体验目标，显式配置规则不应该降级这个体验。
 */
function checkReadOnlyBash(toolName: string, command: string | undefined): PermissionDecision | undefined {
  if (toolName !== "bash" || command === undefined) {
    return undefined;
  }

  if (classifyBashCommand(command) === "read_only") {
    return {
      behavior: "allow",
      decisionReason: "tool_call_allowed_read_only_bash",
    };
  }

  return undefined;
}

/**
 * prepared_action 阶段的 bash 风险处置。
 *
 * 在 checkPreparedAction 里、走正常 rule + mode 流程**之前**调用，对 bash 命令按风险等级
 * 做覆盖式决策。逻辑分三档：
 *
 * 1. 不是 bash、或拿不到 command → 返回 undefined，不干预，由调用方走正常流程。
 * 2. `dangerous` → 直接 deny（与 checkToolCall 的早期短路对齐，双重保险；deny 是硬边界，
 *    后续 applyMode 不会被任何模式降级为 allow）。
 * 3. `network_or_external` → 更严格：
 *    - dontAsk（非交互）模式不能联网 → deny；
 *    - 其余模式强制 confirm，且因为这里直接返回 confirm 决策、不经过 applyMode，
 *      所以 bypassPermissions 也无法把它降级为 allow——避免模型借 bash 偷偷联网。
 * 4. 其余等级（read_only / test_or_build / workspace_write）→ 返回 undefined，
 *    不特殊处理，走正常 rule + mode 流程（保持 verify loop 顺畅）。
 *
 * 返回 undefined 表示无风险覆盖。
 */
function checkBashRisk(
  toolName: string,
  command: string | undefined,
  mode: PermissionMode,
): PermissionDecision | undefined {
  if (toolName !== "bash" || command === undefined) {
    return undefined;
  }

  const risk: BashRiskLevel = classifyBashCommand(command);

  if (risk === "dangerous") {
    return {
      behavior: "deny",
      message: "Command denied: classified as a dangerous, potentially irreversible operation.",
      decisionReason: "prepared_action_denied_dangerous",
    };
  }

  if (risk === "network_or_external") {
    /** 受限非交互模式不能联网。 */
    if (mode === "dontAsk") {
      return {
        behavior: "deny",
        message: "Network/external command requires confirmation and cannot run in dontAsk mode.",
        decisionReason: "prepared_action_denied_network",
      };
    }

    /** 其余模式强制确认，且不被 bypassPermissions 降级为 allow。 */
    return {
      behavior: "confirm",
      message: "This command accesses the network or external state.",
      decisionReason: "prepared_action_requires_confirmation_network",
    };
  }

  /**
   * v0.10：git 破坏性命令强制确认。
   *
   * reset --hard / clean -fd / checkout -- / restore / branch -D 这类命令会丢失
   * 未提交的本地改动，但不影响远端，硬拒绝过于激进（用户偶尔确实需要撤销误改）。
   * 这里走 force-confirm：dontAsk 下 deny，其余模式强制确认，bypassPermissions 不放行。
   *
   * 注意：这些命令在 bash-risk 分类里仍属于 workspace_write，isGitDestructiveCommand
   * 是叠加的额外检查，不改变 BashRiskLevel 5 级分类。
   */
  if (isGitDestructiveCommand(command)) {
    if (mode === "dontAsk") {
      return {
        behavior: "deny",
        message: "Destructive git command requires confirmation and cannot run in dontAsk mode.",
        decisionReason: "prepared_action_denied_git_destructive",
      };
    }

    return {
      behavior: "confirm",
      message: "This is a destructive git operation that may discard uncommitted changes.",
      decisionReason: "prepared_action_requires_confirmation_git_destructive",
    };
  }

  /**
   * v0.10：read_only bash 在 prepared 阶段也直接 allow，和 checkToolCall 对齐。
   *
   * 虽然 checkToolCall 已经返回 allow，但 ToolExecutor 对有 prepare 的工具（bash 是）
   * 会再次调 checkPreparedAction；如果这里不重复短路，只读命令会走到后面的
   * rule+mode 流程，因为 bash 的 isReadOnly=false → baseBehavior=confirm → 又弹确认。
   */
  if (risk === "read_only") {
    return {
      behavior: "allow",
      decisionReason: "prepared_action_allowed_read_only_bash",
    };
  }

  return undefined;
}

function findMatchingRule(rules: ResolvedPermissionRule[], toolName: string): ResolvedPermissionRule | undefined {
  /**
   * v1.0：支持工具名通配规则。
   *
   * - 精确名（read_file、bash）原样匹配；
   * - `*` 匹配"单层"字符：不跨越 `__` 边界，因此 `mcp__github__*` 命中该 server 下的
   *   `mcp__github__create_issue`，但不会误中 `mcp__github__sub__x`（更不会跨 server）。
   *   这与工具名按 `__` 分段的约定一致，避免一条通配规则放大到所有 MCP server。
   * 先精确匹配优先，再按顺序找第一条通配命中，保证可预测。
   */
  const exact = rules.find((rule) => rule.tool === toolName);
  if (exact) return exact;
  return rules.find((rule) => rule.tool.includes("*") && matchToolGlob(rule.tool, toolName));
}

/** 判断工具名是否匹配通配模式；`*` 匹配除 `__` 段边界外的任意字符。 */
function matchToolGlob(pattern: string, toolName: string): boolean {
  // 把 pattern 转成正则：`*` → [^]*? 但不跨越 "__"。逐字符转义其余元字符。
  const regex =
    "^" +
    pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join("(?:(?!__).)*") +
    "$";
  return new RegExp(regex).test(toolName);
}

/** 判断工具名是否是 MCP 投影工具（mcp__<server>__<tool>）。 */
function isMcpTool(toolName: string): boolean {
  return toolName.startsWith("mcp__");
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

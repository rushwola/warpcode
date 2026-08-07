import { spawn } from "node:child_process";

import { WarpcodeError } from "../utils/errors.js";
import { getShellProvider } from "../shell/shell-provider-factory.js";
import { classifyBashCommand, isGitDestructiveCommand, type BashRiskLevel } from "./bash-risk.js";
import { buildBashDescription } from "./bash-prompt.js";
import { redactSecrets } from "./secret-redaction.js";
import {
  DEFAULT_BASH_TIMEOUT_MS,
  MAX_BASH_OUTPUT_BYTES,
  MAX_BASH_TIMEOUT_MS,
} from "./limits.js";
import type { ApprovalStatus, JsonSchema, PreparedToolAction, ToolContext, ToolDefinition, ToolResult } from "./types.js";

/**
 * bash 工具的输入类型。
 *
 * v0.6 只接收命令字符串和可选超时；不暴露 cwd、env、stdin、background 等参数，避免一开始
 * 就扩大命令执行的安全面。命令固定在 workspace root 下执行。
 */
export type BashToolInput = {
  /** 要执行的 shell 命令。 */
  command: string;

  /** 可选超时时间，单位毫秒；不传时使用默认 timeout。 */
  timeoutMs?: number;
};

/**
 * 暴露给模型的 bash 输入 schema。
 *
 * schema 只描述模型该传哪些字段；真正的安全边界在运行时校验、PermissionGate 确认、
 * timeout 和输出截断中。
 */
export const bashInputSchema: JsonSchema = {
  type: "object",
  properties: {
    /** 要执行的命令，提示模型命令会在 workspace root 下运行。 */
    command: {
      type: "string",
      description: "Shell command to run in the workspace root after user approval.",
    },

    /** 可选超时时间，单位毫秒。 */
    timeoutMs: {
      type: "number",
      description: "Optional timeout in milliseconds.",
    },
  },
  /** 至少需要 command 才能执行。 */
  required: ["command"],
  /** 禁止额外字段，避免模型把 v0.6 未实现的 shell 语义塞进输入。 */
  additionalProperties: false,
};

/** prepare 校验后的内部命令结构，timeoutMs 已归一化为有效值。 */
type ParsedBashInput = {
  command: string;
  timeoutMs: number;
};

/** runBashCommand 内部收集到的命令执行结果。 */
type BashExecution = {
  /** 进程正常退出码；被信号终止或 spawn 失败时为 null。 */
  exitCode: number | null;
  /** 终止信号名，例如 SIGTERM；正常退出时为 null。 */
  signal: string | null;
  /** 是否因为超时被 harness 主动终止。 */
  timedOut: boolean;
  /** v0.19：是否因为 turn 被用户中断而终止（非超时、非 spawn 失败）。 */
  cancelled: boolean;
  /** spawn 失败信息，例如命令不存在；正常执行时为 undefined。 */
  spawnError?: string;
  stdout: CapturedStream;
  stderr: CapturedStream;
};

/** 单个输出流的收集结果。 */
type CapturedStream = {
  /** 已解码文本，可能是截断后的前缀。 */
  text: string;
  /** 实际接收到的总字节数，可能大于保留的文本长度。 */
  bytes: number;
  /** 是否因为超过 MAX_BASH_OUTPUT_BYTES 被截断。 */
  truncated: boolean;
};

/**
 * 创建 bash 工具定义。
 *
 * v0.10 Git Workflow 改为工厂函数：description 依赖运行时检测到的 capabilities
 * （例如 gh CLI 是否安装、是否认证），不能是静态常量。类比 createWebSearchTool(searchProvider)
 * 通过闭包注入运行时依赖的模式。
 *
 * capabilities 只影响 description 的内容（给模型的教育文案），不影响执行行为——
 * 执行行为的差异化（危险命令拒绝、破坏性命令 force-confirm、只读自动放行）全部在
 * bash-risk.ts 分类器和 PermissionGate 里实现，和 description 解耦。
 *
 * 注意：这个工具名叫 bash，但初版本质是"本地 shell command runner"。它用 ShellProvider
 * 走显式 shell 路径（v0.6.2），cwd 固定为 workspace root；stdin 忽略，不支持交互式命令。
 */
export function createBashTool(capabilities?: {
  ghCli?: boolean;
  ghAuthenticated?: boolean;
}): ToolDefinition<BashToolInput> {
  return {
    name: "bash",
    description: buildBashDescription(capabilities),
    inputSchema: bashInputSchema,
    /** bash 会产生副作用，必须标记为非只读工具，不能绕过 PermissionGate。 */
    isReadOnly: false,
    /**
     * 命令执行不能安全并发。
     *
     * 命令可能修改 workspace 文件或外部状态，并发执行会产生不可控竞争；后续调度系统应把
     * bash 当作串行执行的副作用工具。
     */
    isConcurrencySafe: false,

    async prepare(input, context): Promise<PreparedToolAction> {
      /**
       * prepare 阶段只负责生成可确认的命令动作，不执行命令。
       * 真正的 spawn 被封装在 commit 中，由 ToolExecutor 在权限通过后调用。
       */
      /** 第一步：校验并归一化输入，得到带有效 timeout 的内部结构。 */
      const parsed = parseBashInput(input);

      /**
       * 第二步：风险分类。
       *
       * 这里分类只是为了把 riskLevel 透传给 CLI 展示和 session log；真正的权限决策
       * （dangerous 拒绝、network/git-destructive 更严格）仍由 PermissionGate 独立完成，
       * 不在工具里做。
       */
      const riskLevel = classifyBashCommand(parsed.command);
      const gitDestructive = isGitDestructiveCommand(parsed.command);

      return {
        /**
         * prompt 是给 PermissionGate 和用户交互层看的确认材料。
         *
         * 这里必须填 command 字段：ToolExecutor 的 run-only 确认路径不会携带 command，
         * 只有 two-phase 的 prepared action 能把命令预览传到 CLI / TUI 展示给用户。
         */
        prompt: {
          toolName: "bash",
          message: buildApprovalMessage(parsed.command, riskLevel, gitDestructive),
          command: parsed.command,
          riskLevel,
        },
        /** prepare 阶段还没有执行命令，approvalStatus 记录为 not_requested。 */
        metadata: createPreparedMetadata(parsed, riskLevel, gitDestructive),
        commit() {
          return runBashCommand(parsed, riskLevel, context);
        },
      };
    },
  };
}

/**
 * 向后兼容：保留一个默认无 capabilities 的 bashTool 常量供测试和旧代码引用。
 *
 * 测试环境一般没有 gh CLI，默认 capabilities = { ghCli: false, ghAuthenticated: false }。
 * 生产环境（bootstrap）使用 createBashTool(ghCaps) 显式传入检测结果。
 */
export const bashTool = createBashTool();

/** 校验 bash 的模型输入，并把错误统一转换为清晰的工具错误。 */
function parseBashInput(input: BashToolInput): ParsedBashInput {
  if (typeof input.command !== "string" || input.command.trim() === "") {
    throw new WarpcodeError("bash requires a non-empty string command.");
  }

  return {
    command: input.command,
    timeoutMs: normalizeTimeout(input.timeoutMs),
  };
}

/**
 * 按风险等级生成确认提示文案。
 *
 * 高风险等级附带醒目警告，让用户在确认界面警觉地知道"这条命令为什么需要更谨慎"，而不是
 * 所有命令都用同一句平淡的提示。dangerous 命令通常在 PermissionGate 早期就被直接拒绝、
 * 走不到确认这一步，所以这里主要为 network_or_external / git_destructive 等"需确认但要警惕"
 * 的等级加提示。
 *
 * v0.10：git 破坏性命令（reset --hard / clean -fd 等）虽然在 bash-risk 分类里属于
 * workspace_write，但需要比普通 workspace_write 更醒目的警告，用 gitDestructive 标记
 * 额外附加警告语。
 */
function buildApprovalMessage(
  command: string,
  riskLevel: BashRiskLevel,
  gitDestructive: boolean,
): string {
  const base = `Approve command? ${command}`;
  const warnings: string[] = [];

  const riskWarning = RISK_WARNINGS[riskLevel];
  if (riskWarning) {
    warnings.push(riskWarning);
  }
  if (gitDestructive) {
    warnings.push("⚠️ This is a destructive git operation that may discard uncommitted changes.");
  }

  return warnings.length > 0 ? `${base}\n${warnings.join("\n")}` : base;
}

/** 各风险等级的醒目警告语；没有警告的等级（如 read_only / test_or_build）留空。 */
const RISK_WARNINGS: Partial<Record<BashRiskLevel, string>> = {
  network_or_external: "⚠️ This command accesses the network or external state.",
  workspace_write: "⚠️ This command may modify workspace files.",
  dangerous: "⚠️ This command is classified as dangerous and is normally denied.",
};

/**
 * 归一化超时时间。
 *
 * 不传时使用默认 timeout；传入时必须是有限正数，否则报错；超过最大值则夹紧到上限，
 * 避免模型请求一个几乎不会超时的超长命令把 agent 挂死。
 */
function normalizeTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) {
    return DEFAULT_BASH_TIMEOUT_MS;
  }

  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new WarpcodeError("bash timeoutMs must be a positive finite number.");
  }

  return Math.min(timeoutMs, MAX_BASH_TIMEOUT_MS);
}

/**
 * 真正执行命令的 commit 实现。
 *
 * 只有 ToolExecutor 完成权限确认后才会调用它。内部用 child_process.spawn 启动子进程，
 * 分别收集 stdout / stderr，处理超时和截断，最后组装成 ToolResult。
 */
function runBashCommand(parsed: ParsedBashInput, riskLevel: BashRiskLevel, context: ToolContext): Promise<ToolResult> {
  return new Promise<ToolResult>((resolve) => {
    /**
     * 通过 ShellProvider 执行，而不是直接 spawn(cmd, { shell: true })。
     *
     * - 用显式 shellPath + ["-c", command] 确定地走探测到的 shell。
     * - detached: true 让子进程独立成进程组，便于超时时终止整棵进程树。
     * - env 只透传白名单，剔除 WARPCODE_* 等 secret。
     * - cwd 固定为 workspace root；stdin 忽略，不支持交互式命令。
     */
    const shell = getShellProvider();
    const child = spawn(shell.shellPath, shell.getSpawnArgs(parsed.command), {
      cwd: context.workspace.root,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      env: shell.buildChildEnv(process.env),
    });

    /** 分别收集 stdout / stderr，各自独立做字节上限和截断。 */
    const stdout = createStreamCollector();
    const stderr = createStreamCollector();
    /** 是否因为超时被 harness 主动终止；影响最终 isError 和 content 文案。 */
    let timedOut = false;
    /** v0.19：是否因为 turn 被用户中断而终止（非超时）。cancelled 不算 isError。 */
    let cancelled = false;
    /**
     * Promise 是否已 resolve，防止重复 settle。
     *
     * "error" 和 "close" 事件可能先后触发（例如 spawn 失败后仍会发 close）；用 settled
     * 保证只用第一个到达的终止事件构造结果，避免对同一个 Promise resolve 两次。
     */
    let settled = false;

    /**
     * 超时计时器：到点后标记 timedOut 并终止整棵进程树。
     *
     * v0.6.2 改用 ShellProvider.terminateProcessTree：POSIX 下对进程组发信号，连同子孙进程
     * （npm → node → worker）一起终止，避免孤儿进程残留。
     *
     * 注意一个容易混淆的点：终止的是"已经正常启动的进程"，因此最终走的是下面的 "close"
     * 事件，而不是 "error" 事件。"error" 只在进程压根无法启动这类失败时才触发。所以超时的
     * 链路是：setTimeout → terminateProcessTree → 进程终止 → "close" 回调 resolve
     * （此时 timedOut 已为 true）。
     */
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        shell.terminateProcessTree(child.pid, "SIGTERM");
      }
    }, parsed.timeoutMs);

    /**
     * v0.19：turn 中断时复用同一条进程树终止路径（与超时一致）。
     * signal 由 runtime 注入到 businessContext；abort 到达时立即 kill，不等待命令自然完成。
     * 清理时移除监听，避免泄漏；settled 守卫保证只 settle 一次。
     */
    const onAbort = () => {
      cancelled = true;
      if (child.pid !== undefined) {
        shell.terminateProcessTree(child.pid, "SIGTERM");
      }
    };
    const signal = context.signal;
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const cleanupSignal = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    /**
     * 监听 stdout / stderr 的 "data" 事件，逐块累积输出。
     *
     * 这里的 .on 挂在 child.stdout / child.stderr（可读流）上，和下面挂在 child 上的
     * "error" / "close" 不是同一个对象。
     */
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));

    /**
     * spawn 失败，例如命令无法启动。
     *
     * 这类"执行层错误"不同于命令非零退出：命令根本没有正常运行，因此结果标记为 isError。
     * 超时被 kill 不会进这里（见上面计时器说明），只有进程启动失败才会。
     */
    child.on("error", (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      cleanupSignal();
      resolve(
        buildResult(parsed, riskLevel, {
          exitCode: null,
          signal: null,
          timedOut: false,
          cancelled: false,
          spawnError: error.message,
          stdout: stdout.collect(),
          stderr: stderr.collect(),
        }),
      );
    });

    /**
     * 命令结束（正常退出或被信号终止）。
     *
     * 三种情况都汇聚到这里：正常退出（含非零退出码）、被超时计时器 SIGTERM 杀掉、
     * 或其他信号终止。用 "close" 而不是 "exit"，是为了保证 stdout / stderr 的数据都
     * 已经通过 "data" 事件收完后再 collect，避免丢失尾部输出。
     *
     * 即使被超时 kill，已经收集到的 stdout / stderr 仍然带回，便于模型判断命令进展。
     */
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      cleanupSignal();
      resolve(
        buildResult(parsed, riskLevel, {
          exitCode: code,
          signal,
          timedOut,
          cancelled,
          stdout: stdout.collect(),
          stderr: stderr.collect(),
        }),
      );
    });
  });
}

/**
 * 创建单个输出流的收集器。
 *
 * 累积 chunk 直到 MAX_BASH_OUTPUT_BYTES；达到上限后停止保留新内容并标记 truncated，
 * 避免一条命令的海量输出撑爆内存或污染整个模型上下文。
 */
function createStreamCollector() {
  /** 已保留的输出分片；最终拼接成文本。达到上限后不再追加。 */
  const chunks: Buffer[] = [];
  /** 已保留的字节数，用来判断是否还有额度。 */
  let keptBytes = 0;
  /** 实际接收到的总字节数；即使被截断也继续累加，用于在 metadata 里反映真实输出大小。 */
  let totalBytes = 0;
  /** 是否已经触发截断。一旦为 true，后续 chunk 只统计字节、不再保留内容。 */
  let truncated = false;

  return {
    push(chunk: Buffer): void {
      /** 无论是否截断，都先累加真实总字节数。 */
      totalBytes += chunk.length;

      /** 已经截断后，只统计字节数，不再保留内容，避免内存无限增长。 */
      if (truncated) {
        return;
      }

      /** 当前还能保留多少字节。 */
      const remaining = MAX_BASH_OUTPUT_BYTES - keptBytes;

      /** 整个 chunk 都在额度内：完整保留。 */
      if (chunk.length <= remaining) {
        chunks.push(chunk);
        keptBytes += chunk.length;
        return;
      }

      /**
       * chunk 超出额度：只保留剩余额度内的前缀，超出部分丢弃并标记截断。
       *
       * remaining 可能正好为 0（上一批已填满额度），此时不保留任何内容，直接标记截断。
       * 这里按字节切分，可能切断一个多字节 UTF-8 字符；v0.6 接受这点，最终 toString 会把
       * 残缺字节渲染成替换字符，不影响整体可读性。
       */
      if (remaining > 0) {
        chunks.push(chunk.subarray(0, remaining));
        keptBytes += remaining;
      }
      truncated = true;
    },

    collect(): CapturedStream {
      return {
        /** 把保留下来的分片拼接并解码为 UTF-8 文本。 */
        text: Buffer.concat(chunks).toString("utf8"),
        /** 真实总字节数，可能大于 text 的长度（被截断时）。 */
        bytes: totalBytes,
        truncated,
      };
    },
  };
}

/** 把命令执行结果组装成回灌给模型的 ToolResult。 */
function buildResult(parsed: ParsedBashInput, riskLevel: BashRiskLevel, execution: BashExecution): ToolResult {
  /**
   * 在格式化和回灌之前对输出做 secret 脱敏。
   *
   * stdout / stderr 都过一遍 redactSecrets，把疑似密钥 / token / 密码打码，避免命令意外
   * 打印出的敏感信息进入模型上下文或 session log。这是白名单之外的兜底防御层。
   */
  const stdoutRedaction = redactSecrets(execution.stdout.text);
  const stderrRedaction = redactSecrets(execution.stderr.text);
  const redactedExecution: BashExecution = {
    ...execution,
    stdout: { ...execution.stdout, text: stdoutRedaction.text },
    stderr: { ...execution.stderr, text: stderrRedaction.text },
  };

  const content = formatContent(parsed, redactedExecution);

  /**
   * isError 规则：
   * - 命令正常退出（任何 exit code，包括非零）都不是错误，模型据此继续 verify loop。
   * - 只有 spawn 失败或超时这类"命令没有正常完成"的情况才标记 isError。
   */
  const isError = execution.timedOut || execution.spawnError !== undefined;

  return {
    content,
    ...(isError ? { isError: true } : {}),
    metadata: {
      ...createResultMetadata(parsed, riskLevel, execution),
      stdoutRedacted: stdoutRedaction.redacted,
      stderrRedacted: stderrRedaction.redacted,
    },
  };
}

/** 生成给模型阅读的命令结果文本。 */
function formatContent(parsed: ParsedBashInput, execution: BashExecution): string {
  if (execution.spawnError !== undefined) {
    return `Command failed to start: ${execution.spawnError}`;
  }

  /**
   * 命令回显也要脱敏。
   *
   * 模型写的命令本身可能含 secret（例如 `curl -H "authorization: Bearer xxx"`），
   * 回显时同样过一遍脱敏，避免 secret 从命令行这条路泄漏。
   */
  const lines: string[] = [`Command: ${redactSecrets(parsed.command).text}`];

  if (execution.cancelled) {
    // v0.19：被用户中断终止。已收集到的 stdout/stderr 仍带回，便于模型判断命令进展。
    lines.push("Command cancelled by user.");
  } else if (execution.timedOut) {
    lines.push(`Command timed out after ${parsed.timeoutMs}ms.`);
  } else {
    lines.push(`Exit code: ${execution.exitCode ?? "null"}`);
    if (execution.signal) {
      lines.push(`Signal: ${execution.signal}`);
    }
  }

  lines.push("", "STDOUT:", formatStream(execution.stdout, "stdout"));
  lines.push("", "STDERR:", formatStream(execution.stderr, "stderr"));

  return lines.join("\n");
}

/** 渲染单个输出流文本；空流显示 (empty)，截断时加提示。 */
function formatStream(stream: CapturedStream, label: string): string {
  if (stream.text === "") {
    return stream.truncated ? `[${label} truncated after ${MAX_BASH_OUTPUT_BYTES} bytes]` : "(empty)";
  }

  if (stream.truncated) {
    return [stream.text, `[${label} truncated after ${MAX_BASH_OUTPUT_BYTES} bytes]`].join("\n");
  }

  return stream.text;
}

/** prepare 阶段的 metadata，命令尚未执行。 */
function createPreparedMetadata(
  parsed: ParsedBashInput,
  riskLevel: BashRiskLevel,
  gitDestructive: boolean,
): Record<string, unknown> {
  return {
    command: parsed.command,
    timeoutMs: parsed.timeoutMs,
    riskLevel,
    gitDestructive,
    approvalStatus: "not_requested" satisfies ApprovalStatus,
  };
}

/**
 * 构造命令执行后的结构化 metadata。
 *
 * content 是给模型看的文本；metadata 供 session log、调试、UI 和后续 context manager 使用。
 */
function createResultMetadata(parsed: ParsedBashInput, riskLevel: BashRiskLevel, execution: BashExecution): Record<string, unknown> {
  return {
    command: parsed.command,
    timeoutMs: parsed.timeoutMs,
    riskLevel,
    exitCode: execution.exitCode,
    signal: execution.signal,
    timedOut: execution.timedOut,
    cancelled: execution.cancelled,
    stdoutBytes: execution.stdout.bytes,
    stderrBytes: execution.stderr.bytes,
    stdoutTruncated: execution.stdout.truncated,
    stderrTruncated: execution.stderr.truncated,
    approvalStatus: "approved" satisfies ApprovalStatus,
  };
}

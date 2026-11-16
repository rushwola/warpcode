/**
 * bash 参考工具插件（α3 两个范本工具之二）。
 *
 * 与 read_file 的只读范本互补，本插件演示一个**带副作用的 DIY 工具**的完整标准形状：
 * readOnly:false + classify 风险分级 + describeConfirm 询问文案。工具自身不做任何权限
 * 决策——它只产出四级风险与可读文案，放行/询问/硬拒全部由工具脉的权限经统一完成。
 *
 * 与 v1 src/tools/bash.ts 的边界划分（机制搬家，行为对齐）：
 * - 进程编排（detached 进程组、超时树杀、abort 复用、64KB 流截断、close/error 双事件）
 *   已在 α2 收进 shell 脏腑，本工具只做一次 exec 调用，不碰 child_process；
 * - 五级 BashRiskLevel → 四级 ToolRiskLevel 的折叠在本插件的 classify 包装里完成
 *   （test_or_build 并入 workspace_write），权限针只认四级，不认识任何 bash 语法；
 * - 脱敏不在工具里做：安全 after 针对整条拼装正文统一 redact（含 Command 回显行），
 *   这是 v2"安全纪律挂载化、工具无法忘记"的核心取舍；
 * - v1 的 gh CLI 能力探测、two-phase prepare/commit、readTracker 均不搬（α3 无消费方）。
 */
import type { JsonSchema } from "../../../../llm/provider.js";
import type { Plugin } from "../../../kernel/index.js";
import type { ToolRiskLevel } from "../../../contract/qi.js";
import type { ShellExecResult, ShellZang } from "../../core-zang/shell.js";
import type { WorkspaceZang } from "../../core-zang/workspace.js";
import { classifyBashCommand } from "../../tool-meridian/safety/bash-risk.js";
import {
  DEFAULT_BASH_TIMEOUT_MS,
  MAX_BASH_TIMEOUT_MS,
} from "../../tool-meridian/safety/limits.js";
import type {
  ToolDefinition,
  ToolExecuteContext,
  ToolResult,
} from "../../tool-meridian/types.js";

/**
 * 入参 schema，逐字复制 v1 bashInputSchema：只开放 command 与 timeoutMs 两个面，
 * 不暴露 cwd/env/stdin/background，避免一开始就扩大命令执行的安全面。
 */
const bashInputSchema: JsonSchema = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description: "Shell command to run in the workspace root after user approval.",
    },
    timeoutMs: {
      type: "number",
      description: "Optional timeout in milliseconds.",
    },
  },
  required: ["command"],
  additionalProperties: false,
};

/**
 * α3 新写的静态说明（不复制 v1 bash-prompt.ts）。
 * v1 描述依赖运行时 gh 能力检测且越来越长；v2 把能力探测整体留作 DIY backlog，
 * 说明只讲四件模型真正需要知道的事：在哪跑、要授权、危险会被拒、非零退出是正常反馈。
 */
const BASH_DESCRIPTION = [
  "Run a non-interactive shell command in the workspace root (stdin is ignored).",
  "Read-only commands run without prompting; commands that may modify files or access the network require approval;",
  "dangerous commands (for example recursive force deletion, privilege escalation) are hard-denied and cannot be approved.",
  "A non-zero exit code is normal feedback, not a tool error: inspect stdout/stderr and adjust instead of retrying blindly.",
].join(" ");

/** 五级分类 → 工具脉四级风险的折叠表；test_or_build 并入 workspace_write（spec §7.1）。 */
const RISK_MAPPING: Record<string, ToolRiskLevel> = {
  read_only: "read_only",
  test_or_build: "workspace_write",
  workspace_write: "workspace_write",
  network_or_external: "network_or_external",
  dangerous: "dangerous",
};

/** 从模型入参里防御性取命令字符串；畸形（理论上被 guardedExecute 挡住）返回 undefined。 */
function extractCommand(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const command = (input as { command?: unknown }).command;
  return typeof command === "string" && command.trim() !== "" ? command : undefined;
}

/**
 * 超时归一化，语义逐字对齐 v1 normalizeTimeout：
 * 缺省 120s；非有限正数抛错（由 guardedExecute 归一化进 error outcome）；上限夹紧 600s，
 * 避免模型请求超长超时把 turn 挂死。shell 脏腑内还有一道同样的钳制做纵深防御。
 */
function normalizeTimeout(timeoutMs: unknown): number {
  if (timeoutMs === undefined) return DEFAULT_BASH_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("bash timeoutMs must be a positive finite number.");
  }
  return Math.min(timeoutMs, MAX_BASH_TIMEOUT_MS);
}

/** 组装给模型阅读的英文结果文本，模板对齐 v1 formatContent（脱敏交给安全针，此处不做）。 */
function formatContent(command: string, timeoutMs: number, execution: ShellExecResult): string {
  // spawn 失败：命令压根没启动，提前用单行正文收口（v1 同形态）。
  if (execution.spawnError !== undefined) {
    return `Command failed to start: ${execution.spawnError}`;
  }

  const lines: string[] = [`Command: ${command}`];

  // 三种终止形态互斥：用户中断 / 超时 / 正常退出（含被信号终止与非零退出码）。
  if (execution.cancelled) {
    lines.push("Command cancelled by user.");
  } else if (execution.timedOut) {
    lines.push(`Command timed out after ${timeoutMs}ms.`);
  } else {
    lines.push(`Exit code: ${execution.exitCode ?? "null"}`);
    if (execution.signal) {
      lines.push(`Signal: ${execution.signal}`);
    }
  }

  // shell 脏腑已在流级别做过 64KB 截断，截断标记烤在字符串尾部；空流显式写 (empty)，
  // 不让模型把"没有输出"和"没采集到"混为一谈。
  lines.push("", "STDOUT:", execution.stdout === "" ? "(empty)" : execution.stdout);
  lines.push("", "STDERR:", execution.stderr === "" ? "(empty)" : execution.stderr);

  return lines.join("\n");
}

export function createBashToolPlugin(): Plugin {
  return {
    name: "tool-bash",
    setup(ctx) {
      ctx.service(
        "tool:bash",
        () => {
          const tool: ToolDefinition = {
            name: "bash",
            description: BASH_DESCRIPTION,
            inputSchema: bashInputSchema,
            // 副作用工具：权限针不会走只读零摩擦通道，每次都经 classify 决策。
            readOnly: false,

            classify(input: unknown): ToolRiskLevel {
              const command = extractCommand(input);
              // 拿不到可信命令时保守按工作区写入处理（需要询问），绝不默认只读放行。
              if (!command) return "workspace_write";
              // 安全叶子是 v1 分类器的逐字副本（含连接符拆分、取最高级），
              // 本包装只做级别折叠，不重写任何命令模式规则。
              return RISK_MAPPING[classifyBashCommand(command)];
            },

            describeConfirm(input: unknown): { title: string; detail: string } {
              const command = extractCommand(input) ?? "（无法解析的命令入参）";
              // 标题保持简短供 REPL 单行展示；detail 给完整命令，自定义超时附在后面。
              const timeoutMs =
                typeof input === "object" && input !== null && !Array.isArray(input)
                  ? (input as { timeoutMs?: unknown }).timeoutMs
                  : undefined;
              const detail =
                typeof timeoutMs === "number"
                  ? `$ ${command}\n（超时：${timeoutMs}ms）`
                  : `$ ${command}`;
              return { title: "bash 命令请求授权", detail };
            },

            async execute(execCtx: ToolExecuteContext, input: unknown): Promise<ToolResult> {
              const command = extractCommand(input);
              if (!command) {
                throw new Error("bash requires a non-empty string command.");
              }
              const timeoutMs = normalizeTimeout(
                (input as { timeoutMs?: unknown }).timeoutMs,
              );

              const shell = execCtx.zang.shell as ShellZang;
              const workspace = execCtx.zang.workspace as WorkspaceZang;
              const execution = await shell.exec(command, {
                timeoutMs,
                // cwd 固定 workspace root：模型不能经工具入参把写出到任意目录。
                cwd: workspace.root,
                // turn 级 abort 穿透：中断时 shell 脏腑树杀进程并以 cancelled 收口。
                signal: execCtx.signal,
              });

              // isError 规则对齐 v1：只有"命令没正常完成"（超时 / spawn 失败）才算错误；
              // 非零退出是 verify loop 的正常反馈，用户中断（cancelled）同样不是错误。
              const isError = execution.timedOut || execution.spawnError !== undefined;

              return {
                content: formatContent(command, timeoutMs, execution),
                ...(isError ? { isError: true } : {}),
                // 结构化字段供 session 审计；risk 由 guardedExecute 段统一并入，不在这里重复。
                metadata: {
                  command,
                  timeoutMs,
                  exitCode: execution.exitCode,
                  signal: execution.signal,
                  timedOut: execution.timedOut,
                  cancelled: execution.cancelled,
                  ...(execution.spawnError !== undefined
                    ? { spawnError: execution.spawnError }
                    : {}),
                },
              };
            },
          };
          return tool;
        },
        { inject: ["shell", "workspace"] },
      );
    },
  };
}

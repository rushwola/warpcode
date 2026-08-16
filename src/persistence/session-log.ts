import { mkdir, open } from "node:fs/promises";
import path from "node:path";

import type { FileHandle } from "node:fs/promises";

import type {
  LlmMessage,
  LlmToolCallContent,
  LlmToolResultContent,
} from "../llm/provider.js";
import type { HookExecutionLog } from "../hooks/types.js";
import type { PermissionMode } from "../permissions/types.js";

/**
 * session log 中的一行事件。
 *
 * 注意：SessionLogEvent 不是 LlmMessage。session_start 这类生命周期事件
 * 不会进入 LLM 上下文；只有 type 为 message 的事件才携带一条可进入上下文的 LlmMessage。
 *
 * v0.2 新增 tool_call / tool_result 事件，用于记录工具执行过程。这些事件用于
 * persistence / replay / debug，不应该直接当作 LLM message 发送给模型。
 */
export type SessionLogEvent =
  | {
      type: "session_start";
      id: string;
      createdAt: string;
    }
  | {
      type: "message";
      message: LlmMessage;
    }
  | {
      type: "tool_call";
      toolCall: LlmToolCallContent;
    }
  | {
      type: "tool_result";
      toolResult: LlmToolResultContent;
    }
  | {
      /** v0.14：Hook 执行审计事件，不进入 LLM 上下文。 */
      type: "hook_execution";
      execution: HookExecutionLog;
    }
  | {
      /**
       * v0.16.1：权限模式切换事件（进入/退出 Plan Mode 等）。
       *
       * 不进入 LLM 上下文，只用于 resume 时恢复 PermissionGate 模式，
       * 以及 replay 时展示模式切换标记。恢复时取最后一条该事件的 `to`。
       */
      type: "permission_mode_change";
      from: PermissionMode;
      to: PermissionMode;
      reason: string;
    }
  | {
      /** v0.19：turn 开始边界。不进入 LLM 上下文，仅用于 replay/审计定位 turn 边界。 */
      type: "turn_started";
      turnId: string;
    }
  | {
      /** v0.19：turn 被用户中断后收敛回 idle 的边界。不进入 LLM 上下文。 */
      type: "turn_aborted";
      turnId: string;
      reason: string;
    }
  | {
      /**
       * v0.21：会话级模型切换。不进入 LLM 上下文，只用于 resume 时恢复用户上次
       * 选择的模型（取最后一条该事件的 ref）以及 replay 审计。
       */
      type: "model_switched";
      /** 规范引用 "providerId/modelId"。 */
      ref: string;
      providerId: string;
      modelId: string;
      reason: string;
    }
  | {
      /**
       * v1.0 MCP：server 连接状态变化审计事件。
       * 不进入 LLM 上下文，仅用于 replay/时间线与问题排查。
       */
      type: "mcp_connect";
      serverId: string;
      /** 连接结果状态（connected / failed / untrusted 等）。 */
      status: string;
      transport: "stdio" | "http";
      error?: string;
    }
  | {
      /** v1.0 MCP：server 主动断开或被禁用。 */
      type: "mcp_disconnect";
      serverId: string;
      reason: string;
    }
  | {
      /**
       * v1.0 MCP：一次 tools/call 的审计记录。
       * args 已脱敏（密钥打码）；resultPreview 截断到合理长度，不写全量 base64/blob。
       */
      type: "mcp_tool_call";
      serverId: string;
      toolName: string;
      args: Record<string, unknown>;
      isError?: boolean;
      resultPreview?: string;
    }
  | {
      /** v1.0 MCP：resources/read 审计。 */
      type: "mcp_resource_read";
      serverId: string;
      uri: string;
    }
  | {
      /** v1.0 MCP：连接/调用期错误审计。 */
      type: "mcp_error";
      serverId: string;
      message: string;
      kind?: string;
    }
  | {
      /** v1.0 MCP：OAuth 授权流程的关键节点审计（start/success/fail/refresh）。 */
      type: "mcp_auth";
      serverId: string;
      phase: "started" | "succeeded" | "failed" | "refreshed";
      message?: string;
    }
  | {
      /** v1.0 MCP：server 信任审批结果（trusted/untrusted/denied）。 */
      type: "mcp_trust";
      serverId: string;
      decision: "trusted" | "untrusted" | "denied";
    }
  | {
      /** v1.0 MCP：elicitation 表单请求的应答结果。 */
      type: "mcp_elicitation";
      serverId: string;
      action: "accept" | "decline" | "cancel";
    };

/**
 * 一个打开中的 session log。
 *
 * v0.2 仍然只负责写入 JSONL，不负责 replay / resume。后续 v0.7 可以基于这个文件格式
 * 实现会话恢复和回放。
 */
export type SessionLog = {
  id: string;
  filePath: string;
  write(event: SessionLogEvent): Promise<void>;
  close(): Promise<void>;
};

/**
 * 默认 session 日志目录。
 *
 * 放在项目工作区的 `.warpcode/sessions/` 下，便于后续做项目级 session 管理。
 */
const DEFAULT_SESSION_DIR = path.join(".warpcode", "sessions");

/**
 * 创建一个新的 JSONL session log。
 *
 * 每次启动 CLI 都会生成一个新的 session id 和对应文件。创建完成后立即写入
 * session_start 事件，让日志从第一行就能标识这次会话。
 *
 * 如需恢复已有会话，使用 openSessionLog。
 *
 * @param options.cwd - 工作区根目录（必填）。会话文件写入 `<cwd>/.warpcode/sessions/`。
 *   不提供默认值是为了避免在 process.cwd() 不可靠的环境（如 VSCode 扩展宿主，
 *   其 cwd 是 "/"）里悄悄写错位置。
 */
export async function createSessionLog(options: {
  cwd: string;
  now?: () => Date;
}): Promise<SessionLog> {
  const cwd = options.cwd;
  const now = options.now ?? (() => new Date());
  const id = createSessionId(now());

  await mkdir(path.join(cwd, DEFAULT_SESSION_DIR), { recursive: true });

  return openSessionLog(id, { cwd, now, writeStartEvent: true });
}

/**
 * 打开一个已有的 session log。
 *
 * resume 场景使用：复用旧会话的 ID，以追加模式打开文件，不写入新的 session_start。
 *
 * @param sessionId - 要打开的会话 ID
 * @param options.cwd - 工作区根目录（必填）
 * @param options.writeStartEvent - 是否写入 session_start 事件（新建会话时 true，恢复时 false）
 */
export async function openSessionLog(
  sessionId: string,
  options: {
    cwd: string;
    now?: () => Date;
    writeStartEvent?: boolean;
  }
): Promise<SessionLog> {
  const cwd = options.cwd;
  const now = options.now ?? (() => new Date());
  const writeStartEvent = options.writeStartEvent ?? false;

  const sessionsDir = path.join(cwd, DEFAULT_SESSION_DIR);
  await mkdir(sessionsDir, { recursive: true });

  const filePath = path.join(sessionsDir, `${sessionId}.jsonl`);
  const file = await open(filePath, "a");
  const log = createSessionLogWriter({ id: sessionId, filePath, file });

  if (writeStartEvent) {
    await log.write({
      type: "session_start",
      id: sessionId,
      createdAt: now().toISOString(),
    });
  }

  return log;
}

/**
 * 创建 session log 写入器。
 *
 * 单独抽出这个函数，是为了让文件句柄生命周期集中管理。后续如果要把日志写入数据库
 * 或者增加 flush / rotation，也可以从这里替换实现。
 */
function createSessionLogWriter(input: {
  id: string;
  filePath: string;
  file: FileHandle;
}): SessionLog {
  return {
    id: input.id,
    filePath: input.filePath,

    async write(event: SessionLogEvent): Promise<void> {
      await writeJsonLine(input.file, event);
    },

    async close(): Promise<void> {
      await input.file.close();
    },
  };
}

/**
 * 把一个事件写成 JSONL 的一行。
 *
 * JSONL 的优势是 append-friendly：每个事件都是独立 JSON，程序崩溃时也更容易恢复
 * 已经写入的部分。v0.2 只写，不读。
 */
async function writeJsonLine(file: FileHandle, event: SessionLogEvent): Promise<void> {
  await file.write(`${JSON.stringify(event)}\n`);
}

/**
 * 生成简单的 session id。
 *
 * id 中包含时间戳，方便人眼按文件名大致判断创建时间；后缀随机值用于避免同一毫秒
 * 启动多个 session 时文件名冲突。
 */
function createSessionId(now: Date): string {
  const timestamp = now.toISOString().replace(/[:.]/g, "-");
  const random = Math.random().toString(36).slice(2, 8);

  return `session-${timestamp}-${random}`;
}

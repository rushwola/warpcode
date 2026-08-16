import {
  getMostRecentSession,
  listSessions,
  writeSessionMetadata,
  readSessionMetadata,
  type SessionMetadata,
} from "../persistence/session-metadata.js";
import { openSessionLog, createSessionLog } from "../persistence/session-log.js";
import { readSessionEvents, rebuildMessages } from "../persistence/session-reader.js";
import type { SessionLogEvent } from "../persistence/session-log.js";
import type { PermissionMode } from "../permissions/types.js";
import { extractTodosFromMessages, isAllCompleted } from "../working-memory/todo/extract.js";
import { resolveModelRef } from "../config/model-ref.js";
import type { ResolvedModel } from "../config/types.js";
import { WarpcodeError } from "../utils/errors.js";
import type { AppDependencies } from "../runtime/bootstrap.js";
import { RunningSession } from "./running-session.js";

// 注意：session 层不依赖 cli 层。
// runRepl / promptContinueLastSession 等需要用户交互的逻辑，
// 留在 cli 层或单独的 presentation 层。

/**
 * 列出所有会话。
 *
 * Application 层用例：只负责获取数据，不负责展示格式。
 * CLI 层负责把数据格式化为用户友好的输出。
 *
 * @param cwd - 工作区根目录（必填）
 */
export async function getAllSessions(cwd: string): Promise<SessionMetadata[]> {
  return listSessions({ cwd });
}

/**
 * 会话准备结果数据。
 *
 * application 层只做数据准备，不负责启动 REPL。
 * CLI 层拿到这些数据后，负责启动 REPL。
 *
 * 架构原则：Manager 层负责创建和组装所有 Agent 层对象，
 * CLI 层只消费，不直接 new 内部对象。
 */
export type SessionPreparationResult = {
  sessionLog: Awaited<ReturnType<typeof openSessionLog>>;
  initialMessages: ReturnType<typeof rebuildMessages>;
  /** 运行时会话上下文，封装 turnCount 和 usage 统计 */
  runningSession: RunningSession;
  /**
   * v0.16.1：resume 时从 session log 恢复的权限模式。
   *
   * 取最后一条 permission_mode_change 事件的 `to`；没有该事件时为 undefined，
   * 表示沿用 bootstrap 的初始模式（default）。
   */
  restoredMode?: PermissionMode;
  /**
   * v0.21：resume 时从 session log 恢复的会话模型选择。
   *
   * 取最后一条 model_switched 事件的 ref 重新解析；无记录或已无法解析时为 undefined，
   * 沿用 bootstrap 的 config.model。
   */
  restoredModel?: ResolvedModel;
};

/**
 * 准备新建会话的数据。
 *
 * 创建 sessionLog、metadata 和 runningSession，供 CLI 层启动 REPL 使用。
 *
 * 架构原则：Manager 层是"会话工厂"，负责创建和组装所有相关对象，
 * 确保 CLI 层不需要知道对象创建细节。
 *
 * @param name - 会话名（可选）
 * @param deps - 应用依赖
 * @param cwd - 工作区根目录（必填；调用方负责传入 workspace.root）
 */
export async function prepareNewSession(
  name: string | undefined,
  deps: AppDependencies,
  cwd: string,
): Promise<SessionPreparationResult> {
  const sessionLog = await createSessionLog({ cwd });

  await writeSessionMetadata(sessionLog.id, {
    name: name ?? null,
    // v0.21：记录主 agent 解析后的 provider id 与上游 model id（不再是 env.provider/model 字符串）。
    provider: deps.mainModel.providerId,
    model: deps.mainModel.upstreamModelId,
    // 规范引用，用于会话列表展示与（resume 时若没有 model_switched 事件）对齐当前模型。
    modelRef: `${deps.mainModel.providerId}/${deps.mainModel.modelId}`,
    cwd,
  }, { cwd });

  // 读取刚创建的 metadata
  const metadata = await readSessionMetadata(sessionLog.id, { cwd });
  if (!metadata) {
    throw new Error("Failed to read session metadata");
  }

  // Manager 层负责创建 RunningSession，CLI 层直接使用
  const runningSession = new RunningSession(
    sessionLog.id,
    sessionLog,
    metadata.turnCount,
    metadata.usage,
    cwd,       // 必填：cwd 必须在 initialTodos 之前
    undefined, // initialTodos: 新会话为空
  );

  return {
    sessionLog,
    initialMessages: [],
    runningSession,
  };
}

/**
 * 准备恢复会话的数据。
 *
 * 读取 JSONL 重建上下文，打开 sessionLog，创建 RunningSession。
 * CLI 层负责用这些数据启动 REPL。
 *
 * 架构原则：Manager 层是"会话工厂"，负责创建和组装所有相关对象，
 * 确保 CLI 层不需要知道对象创建细节。
 *
 * @param sessionId - 要恢复的会话 ID
 * @param deps - 应用依赖
 * @param cwd - 工作区根目录（必填；调用方负责传 workspace.root）
 */
export async function prepareResumeSession(
  sessionId: string,
  deps: AppDependencies,
  cwd: string,
): Promise<SessionPreparationResult> {
  // 读取历史事件并重建上下文
  const events = await readSessionEvents(sessionId, { cwd });
  const initialMessages = rebuildMessages(events);

  // 复用旧会话的 ID 继续写入
  const sessionLog = await openSessionLog(sessionId, { cwd });

  // 读取现有 metadata（包含历史 turnCount 和 usage）
  const metadata = await readSessionMetadata(sessionId, { cwd });
  if (!metadata) {
    throw new Error(`Session metadata not found: ${sessionId}`);
  }

  // 更新 metadata：标记为活跃
  await writeSessionMetadata(sessionId, {
    lastActiveAt: new Date().toISOString(),
  }, { cwd });

  // v0.9：从历史消息中提取最近一次 update_todo 的 state，恢复 todo 列表
  // 如果最后一次是全 completed，传空数组（isAllCompleted 判断），避免 resume 后还显示已完成任务
  const restoredTodos = extractTodosFromMessages(initialMessages);
  const initialTodos = isAllCompleted(restoredTodos) ? [] : restoredTodos;

  // Manager 层负责创建 RunningSession，CLI 层直接使用
  // v1.0 MCP：从 metadata 恢复已加载 deferred 工具集合。这里先原样传入；对"工具已不
  // 在注册表 / server 已下线"的过期名字，由 assembler 调 toLlmToolDefinitions 时容错
  // 跳过（registry 里没有就不导出），registry 侧 buildInjection 也只列在线 server 的
  // 工具，因此过期名字是惰性无害的。Step 11 可在 registry 就绪后做一次主动过滤。
  const runningSession = new RunningSession(
    sessionId,
    sessionLog,
    metadata.turnCount,
    metadata.usage,
    cwd,                              // 必填：cwd 在 initialTodos 之前
    initialTodos,                     // v0.9：传入恢复的 todo state
    metadata.loadedMcpTools ?? [],    // v1.0：恢复已加载 MCP 工具集合
  );

  // v0.16.1：扫描权限模式切换事件，恢复到最后一次切换后的模式。
  // 模式切换事件不进入 LLM 上下文（rebuildMessages 只取 message 事件），
  // 因此必须从完整 events 中单独提取。最新事件获胜。
  const restoredMode = extractLastPermissionMode(events);

  // v0.21：扫描最后一次模型切换事件，恢复用户上次在会话里选的模型。切换事件同样
  // 不进 LLM 上下文，单独提取。重新解析（而非直接用日志里的字符串），因为两次会话
  // 之间 provider/凭证可能已变更；解析失败（provider 被删、key 被撤）时静默回退到
  // config.model，不让整个 resume 失败——用户仍能用默认模型继续这个会话。
  const restoredModel = resolveRestoredModel(events, deps);

  return {
    sessionLog,
    initialMessages,
    runningSession,
    restoredMode,
    restoredModel,
  };
}

/**
 * 从 session 事件序列中提取最后一次模型切换的 ref 并解析为 ResolvedModel。
 *
 * 没有切换事件，或记录的 ref 已无法解析时返回 undefined，调用方据此沿用默认模型。
 */
function resolveRestoredModel(
  events: SessionLogEvent[],
  deps: AppDependencies,
): ResolvedModel | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === "model_switched") {
      try {
        return resolveModelRef(
          event.ref,
          deps.config,
          deps.config.registry,
          "session model",
        );
      } catch (err) {
        // 记录的模型已不可用（provider 删除/凭证撤销等）：不阻断 resume，
        // 回退到默认模型。info 级别提示，交由上层日志通道。
        if (err instanceof WarpcodeError) {
          console.warn(
            `[session] restored model "${event.ref}" is no longer usable: ${err.message}`,
          );
        }
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * 从 session 事件序列中提取最后一次权限模式切换的目标模式。
 *
 * 没有任何模式切换事件时返回 undefined，调用方据此沿用初始模式。
 */
function extractLastPermissionMode(events: SessionLogEvent[]): PermissionMode | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === "permission_mode_change") {
      return event.to;
    }
  }
  return undefined;
}

/**
 * 获取最近活跃的会话。
 *
 * 用于启动时的"是否继续"提示。
 *
 * @param cwd - 工作区根目录（必填）
 */
export async function getLastSession(cwd: string): Promise<SessionMetadata | null> {
  return getMostRecentSession({ cwd });
}

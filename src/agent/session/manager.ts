import {
  getMostRecentSession,
  listSessions,
  writeSessionMetadata,
  readSessionMetadata,
  type SessionMetadata,
} from "../../persistence/session-metadata.js";
import { openSessionLog, createSessionLog } from "../../persistence/session-log.js";
import { readSessionEvents, rebuildMessages } from "../../persistence/session-reader.js";
import type { AppDependencies } from "../bootstrap.js";
import { RunningSession } from "./running-session.js";

// 注意：agent/session 层不依赖 cli 层。
// runRepl / promptContinueLastSession 等需要用户交互的逻辑，
// 留在 cli 层或单独的 presentation 层。

/**
 * 列出所有会话。
 *
 * Application 层用例：只负责获取数据，不负责展示格式。
 * CLI 层负责把数据格式化为用户友好的输出。
 */
export async function getAllSessions(): Promise<SessionMetadata[]> {
  return listSessions();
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
};

/**
 * 准备新建会话的数据。
 *
 * 创建 sessionLog、metadata 和 runningSession，供 CLI 层启动 REPL 使用。
 *
 * 架构原则：Manager 层是"会话工厂"，负责创建和组装所有相关对象，
 * 确保 CLI 层不需要知道对象创建细节。
 */
export async function prepareNewSession(
  name: string | undefined,
  deps: AppDependencies
): Promise<SessionPreparationResult> {
  const sessionLog = await createSessionLog();

  await writeSessionMetadata(sessionLog.id, {
    name: name ?? null,
    provider: deps.env.provider,
    model: deps.env.model,
    cwd: process.cwd(),
  });

  // 读取刚创建的 metadata
  const metadata = await readSessionMetadata(sessionLog.id);
  if (!metadata) {
    throw new Error("Failed to read session metadata");
  }

  // Manager 层负责创建 RunningSession，CLI 层直接使用
  const runningSession = new RunningSession(
    sessionLog.id,
    sessionLog,  // ✅ 传入 sessionLog，RunningSession 统一持有
    metadata.turnCount,
    metadata.usage,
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
 */
export async function prepareResumeSession(
  sessionId: string,
  deps: AppDependencies
): Promise<SessionPreparationResult> {
  // 读取历史事件并重建上下文
  const events = await readSessionEvents(sessionId);
  const initialMessages = rebuildMessages(events);

  // 复用旧会话的 ID 继续写入
  const sessionLog = await openSessionLog(sessionId);

  // 读取现有 metadata（包含历史 turnCount 和 usage）
  const metadata = await readSessionMetadata(sessionId);
  if (!metadata) {
    throw new Error(`Session metadata not found: ${sessionId}`);
  }

  // 更新 metadata：标记为活跃
  await writeSessionMetadata(sessionId, {
    lastActiveAt: new Date().toISOString(),
  });

  // Manager 层负责创建 RunningSession，CLI 层直接使用
  const runningSession = new RunningSession(
    sessionId,
    sessionLog,  // ✅ 传入 sessionLog，RunningSession 统一持有
    metadata.turnCount,
    metadata.usage,
  );

  return {
    sessionLog,
    initialMessages,
    runningSession,
  };
}

/**
 * 获取最近活跃的会话。
 *
 * 用于启动时的"是否继续"提示。
 */
export async function getLastSession(): Promise<SessionMetadata | null> {
  return getMostRecentSession();
}

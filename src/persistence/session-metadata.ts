import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * 会话元数据类型。
 *
 * 存储会话的摘要信息，包括模型、起止时间、轮数、token 使用量等。
 * 独立存储在 `.loopforge/sessions/{id}.meta.json`，无需扫描整个 JSONL 即可快速获取。
 */
export type SessionMetadata = {
  id: string;
  name: string | null;
  provider: string;
  model: string;
  cwd: string;
  createdAt: string;
  lastActiveAt: string;
  turnCount: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
};

/**
 * 会话日志目录（与 session-log.ts 保持一致）。
 */
const DEFAULT_SESSION_DIR = path.join(".loopforge", "sessions");

/**
 * 获取会话目录路径。
 */
function getSessionsDir(cwd: string): string {
  return path.join(cwd, DEFAULT_SESSION_DIR);
}

/**
 * 获取 metadata 文件路径。
 */
function getMetadataPath(sessionId: string, cwd: string): string {
  return path.join(getSessionsDir(cwd), `${sessionId}.meta.json`);
}

/**
 * 写入/更新会话 metadata。
 *
 * 支持增量更新：传入部分字段即可，现有字段会被保留。
 *
 * @param sessionId - 会话 ID
 * @param data - 要更新的 metadata 字段（增量）
 * @param options.cwd - 工作区根目录，默认 process.cwd()
 */
export async function writeSessionMetadata(
  sessionId: string,
  data: Partial<SessionMetadata>,
  options?: { cwd?: string }
): Promise<void> {
  const cwd = options?.cwd ?? process.cwd();
  const sessionsDir = getSessionsDir(cwd);
  const filePath = getMetadataPath(sessionId, cwd);

  // 确保目录存在
  await mkdir(sessionsDir, { recursive: true });

  // 读取现有 metadata（如果存在）
  let existing: Partial<SessionMetadata> = {};
  try {
    const content = await readFile(filePath, "utf8");
    existing = JSON.parse(content);
  } catch {
    // 文件不存在则新建
  }

  // 合并并写入
  const merged: SessionMetadata = {
    id: sessionId,
    name: null,
    provider: "unknown",
    model: "unknown",
    cwd,
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    turnCount: 0,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    ...existing,
    ...data,
  };

  await writeFile(filePath, JSON.stringify(merged, null, 2), "utf8");
}

/**
 * 读取单个会话的 metadata。
 *
 * @param sessionId - 会话 ID
 * @param options.cwd - 工作区根目录，默认 process.cwd()
 * @returns metadata 对象，不存在则返回 null
 */
export async function readSessionMetadata(
  sessionId: string,
  options?: { cwd?: string }
): Promise<SessionMetadata | null> {
  const cwd = options?.cwd ?? process.cwd();
  const filePath = getMetadataPath(sessionId, cwd);

  try {
    const content = await readFile(filePath, "utf8");
    return JSON.parse(content);
  } catch {
    return null;
  }
}

/**
 * 扫描会话目录，列出所有会话的 metadata。
 *
 * 按 lastActiveAt 倒序排列，最近活跃的会话在前。
 *
 * @param options.cwd - 工作区根目录，默认 process.cwd()
 */
export async function listSessions(options?: { cwd?: string }): Promise<SessionMetadata[]> {
  const cwd = options?.cwd ?? process.cwd();
  const sessionsDir = getSessionsDir(cwd);

  try {
    const files = await readdir(sessionsDir);
    // 只处理 .meta.json 文件
    const metaFiles = files.filter((f) => f.endsWith(".meta.json"));

    // 并行读取所有 metadata
    const metadataList = await Promise.all(
      metaFiles.map(async (file) => {
        try {
          const content = await readFile(path.join(sessionsDir, file), "utf8");
          return JSON.parse(content) as SessionMetadata;
        } catch {
          return null;
        }
      })
    );

    // 过滤掉读取失败的，按 lastActiveAt 倒序
    return metadataList
      .filter((m): m is SessionMetadata => m !== null)
      .sort((a, b) => new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime());
  } catch {
    // 目录不存在时返回空数组
    return [];
  }
}

/**
 * 获取最近活跃的会话。
 *
 * 用于启动时提示"是否继续上次会话"。
 *
 * @param options.cwd - 工作区根目录，默认 process.cwd()
 * @returns 最近的会话 metadata，无会话则返回 null
 */
export async function getMostRecentSession(options?: {
  cwd?: string;
}): Promise<SessionMetadata | null> {
  const sessions = await listSessions(options);
  return sessions[0] ?? null;
}

import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * 会话元数据类型。
 *
 * 存储会话的摘要信息，包括模型、起止时间、轮数、token 使用量等。
 * 独立存储在 `.warpcode/sessions/{id}.meta.json`，无需扫描整个 JSONL 即可快速获取。
 */
export type SessionMetadata = {
  id: string;
  name: string | null;
  provider: string;
  model: string;
  /**
   * v0.21：会话当前模型的规范引用 "providerId/modelId"。
   *
   * 新建会话时写入 config.model；用户运行时切换模型后更新。resume 时以 session log
   * 最后一条 model_switched 为准，metadata 仅用于会话列表快速展示，不参与上下文重建。
   */
  modelRef?: string;
  cwd: string;
  createdAt: string;
  lastActiveAt: string;
  turnCount: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  /**
   * v1.0 MCP：本会话已从 deferred 实体化的 MCP 工具全名。
   *
   * resume 时读回，经"工具仍在注册表且 server 在线"过滤后传给 RunningSession，
   * 使跨会话恢复后已加载工具的 schema 仍能继续导出。缺失字段视为空数组（旧会话）。
   */
  loadedMcpTools?: string[];
};

/**
 * 会话日志目录（与 session-log.ts 保持一致）。
 */
const DEFAULT_SESSION_DIR = path.join(".warpcode", "sessions");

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
 * @param options.cwd - 工作区根目录（必填）。不提供默认值是为了避免在
 *   process.cwd() 不可靠的环境（如 VSCode 扩展宿主，cwd 是 "/"）写错位置。
 */
export async function writeSessionMetadata(
  sessionId: string,
  data: Partial<SessionMetadata>,
  options: { cwd: string }
): Promise<void> {
  const cwd = options.cwd;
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
 * @param options.cwd - 工作区根目录（必填）
 * @returns metadata 对象，不存在则返回 null
 */
export async function readSessionMetadata(
  sessionId: string,
  options: { cwd: string }
): Promise<SessionMetadata | null> {
  const cwd = options.cwd;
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
 * @param options.cwd - 工作区根目录（必填）
 */
export async function listSessions(options: { cwd: string }): Promise<SessionMetadata[]> {
  const cwd = options.cwd;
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
 * @param options.cwd - 工作区根目录（必填）
 * @returns 最近的会话 metadata，无会话则返回 null
 */
export async function getMostRecentSession(options: {
  cwd: string;
}): Promise<SessionMetadata | null> {
  const sessions = await listSessions(options);
  return sessions[0] ?? null;
}

/**
 * 获取 session log 文件路径（.jsonl）。
 */
function getSessionLogPath(sessionId: string, cwd: string): string {
  return path.join(getSessionsDir(cwd), `${sessionId}.jsonl`);
}

/**
 * 删除一个会话及其所有相关文件。
 *
 * 删除 .meta.json 和 .jsonl 两个文件。文件不存在时静默返回，不报错。
 *
 * @param sessionId - 会话 ID
 * @param options.cwd - 工作区根目录（必填）
 */
export async function deleteSession(
  sessionId: string,
  options: { cwd: string },
): Promise<void> {
  const cwd = options.cwd;
  const metaPath = getMetadataPath(sessionId, cwd);
  const logPath = getSessionLogPath(sessionId, cwd);

  await Promise.all([
    rm(metaPath, { force: true }),
    rm(logPath, { force: true }),
  ]);
}

/**
 * 重命名会话（更新 metadata 中的 name 字段）。
 *
 * name 为空字符串或 null 时清除自定义名称。
 *
 * @param sessionId - 会话 ID
 * @param name - 新名称，null/空字符串表示清除
 * @param options.cwd - 工作区根目录（必填）
 */
export async function renameSession(
  sessionId: string,
  name: string | null,
  options: { cwd: string },
): Promise<void> {
  const normalizedName = name?.trim() || null;
  await writeSessionMetadata(sessionId, { name: normalizedName }, options);
}

/**
 * 清空所有会话（删除 sessions 目录下所有 .meta.json 和 .jsonl 文件）。
 *
 * 保留 sessions 目录本身。只删除符合命名规范的文件（*.meta.json 和 *.jsonl），
 * 不递归删除目录，避免误删其他东西。
 *
 * @param options.cwd - 工作区根目录（必填）
 */
export async function clearAllSessions(options: { cwd: string }): Promise<void> {
  const cwd = options.cwd;
  const sessionsDir = getSessionsDir(cwd);

  let files: string[];
  try {
    files = await readdir(sessionsDir);
  } catch {
    // 目录不存在，不用删
    return;
  }

  const toDelete = files.filter(
    (f) => f.endsWith(".meta.json") || f.endsWith(".jsonl"),
  );

  await Promise.all(
    toDelete.map((f) => rm(path.join(sessionsDir, f), { force: true })),
  );
}

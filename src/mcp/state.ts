/**
 * MCP server 本机开关状态（spec §5.4/§5.5）。
 *
 * `.warpcode/local/mcp-state.json` 独立于信任记录：信任了也能临时禁用，禁用不需
 * 重新信任。两层叠加：
 * - reason: "manual" —— 用户在面板/CLI 主动关闭；
 * - reason: "denied" —— 在信任卡片点了"拒绝"，启动时不再弹审批。
 *
 * `enabled: true` 不落盘——缺省即启用，`enable` 是删除条目而非写 true，保持文件精简。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { WarpcodeError } from "../utils/errors.js";
import { ensureLocalDirGitIgnored } from "./local-dir.js";

const STATE_VERSION = 1 as const;

export type ServerStateReason = "manual" | "denied";

/** 单个 server 的本机状态（只记录"被关掉/被拒"的情况）。 */
export type ServerState = {
  enabled: false;
  updatedAt: string;
  reason: ServerStateReason;
};

/** mcp-state.json 文件结构。 */
export type StateFile = {
  version: 1;
  servers: Record<string, ServerState>;
};

export function stateFilePath(workspaceRoot: string): string {
  return join(workspaceRoot, ".warpcode", "local", "mcp-state.json");
}

export function readStateFile(workspaceRoot: string): StateFile {
  const path = stateFilePath(workspaceRoot);
  if (!existsSync(path)) return { version: STATE_VERSION, servers: {} };

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { version: STATE_VERSION, servers: {} };
  }
  if (!isRecord(raw) || raw.version !== STATE_VERSION || !isRecord(raw.servers)) {
    return { version: STATE_VERSION, servers: {} };
  }
  return raw as StateFile;
}

export function writeStateFile(workspaceRoot: string, state: StateFile): void {
  const path = stateFilePath(workspaceRoot);
  try {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true });
    // 第二道防线：确保 local/ 不会被误提交（本机开关跟人走，不跟仓库走）。
    ensureLocalDirGitIgnored(dir);
    writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  } catch (error) {
    throw new WarpcodeError(
      `Failed to write MCP state file at ${path}: ${(error as Error).message}`,
    );
  }
}

/** 禁用一个 server（reason 区分手动关闭 / 信任卡片拒绝）。 */
export function disableServer(
  state: StateFile,
  id: string,
  reason: ServerStateReason,
  now: Date,
): StateFile {
  return {
    version: STATE_VERSION,
    servers: {
      ...state.servers,
      [id]: { enabled: false, updatedAt: now.toISOString(), reason },
    },
  };
}

/** 启用一个 server —— 删除本机条目（缺省即启用）；不存在时幂等。 */
export function enableServer(state: StateFile, id: string): StateFile {
  if (!(id in state.servers)) return state;
  const next: StateFile = { version: STATE_VERSION, servers: { ...state.servers } };
  delete next.servers[id];
  return next;
}

/** 返回该 server 的本机状态；无条目视为启用。 */
export function getServerState(state: StateFile, id: string): ServerState | undefined {
  return state.servers[id];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

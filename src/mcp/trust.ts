/**
 * MCP server 信任记录（spec §5.2/§5.3/§5.4）。
 *
 * 威胁模型：`.mcp.json` 进 git，恶意仓库可声明一个 stdio server 执行任意命令。
 * 因此项目级 server（来自 .mcp.json 或项目 warpcode.jsonc）首次启动不自动连接，
 * 必须经用户审批。审批通过后把"指纹"写入 `.warpcode/local/mcp-trust.json`；下次启动
 * 重算当前配置指纹，匹配才免审批。
 *
 * 指纹只覆盖命令/参数/URL（不覆盖 env/header，因为 token 轮换不应触发重审）：
 * - stdio：sha256(transport + command + "\0" + args.join("\0"))
 * - http： sha256(transport + url)
 *
 * 全局 server（~/.warpcode/warpcode.jsonc）由用户自己配置，预信任，不写此文件。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ResolvedMcpServerConfig } from "../config/types.js";
import { WarpcodeError } from "../utils/errors.js";
import { ensureLocalDirGitIgnored } from "./local-dir.js";

const TRUST_VERSION = 1 as const;

/** 一条已批准的信任记录。 */
export type TrustedServer = {
  fingerprint: string;
  transport: "stdio" | "http";
  /** ISO 时间戳。 */
  approvedAt: string;
  /** stdio 审计冗余：人类可读命令串（command + args）。 */
  approvedCommand?: string;
  /** http 审计冗余：人类可读 URL。 */
  approvedUrl?: string;
};

/** mcp-trust.json 文件结构。 */
export type TrustFile = {
  version: 1;
  trusted: Record<string, TrustedServer>;
};

/** 计算单个 server 的指纹（spec §5.3）。 */
export function computeFingerprint(server: ResolvedMcpServerConfig): string {
  const hash = createHash("sha256");
  if (server.transport === "stdio") {
    hash.update(`stdio\0${server.command}\0${server.args.join("\0")}`);
  } else {
    hash.update(`http\0${server.url}`);
  }
  return hash.digest("hex");
}

/** stdio 审计冗余串。 */
function approvedCommandFor(server: Extract<ResolvedMcpServerConfig, { transport: "stdio" }>): string {
  return [server.command, ...server.args].join(" ");
}

export function trustFilePath(workspaceRoot: string): string {
  return join(workspaceRoot, ".warpcode", "local", "mcp-trust.json");
}

/** 读取信任文件；不存在或损坏返回空表（损坏不阻塞启动，当作未信任处理）。 */
export function readTrustFile(workspaceRoot: string): TrustFile {
  const path = trustFilePath(workspaceRoot);
  if (!existsSync(path)) return { version: TRUST_VERSION, trusted: {} };

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { version: TRUST_VERSION, trusted: {} };
  }
  if (!isRecord(raw) || raw.version !== TRUST_VERSION || !isRecord(raw.trusted)) {
    return { version: TRUST_VERSION, trusted: {} };
  }
  return raw as TrustFile;
}

/**
 * 判断某 server 的当前指纹是否已被信任。
 *
 * 全局 server 由调用方预先短路（不查此文件）。
 */
export function isTrusted(server: ResolvedMcpServerConfig, trust: TrustFile): boolean {
  const entry = trust.trusted[server.id];
  if (!entry) return false;
  return entry.fingerprint === computeFingerprint(server);
}

/** 批准一个项目级 server（写入指纹 + 审计冗余），返回更新后的信任表。 */
export function trustServer(
  server: ResolvedMcpServerConfig,
  trust: TrustFile,
  now: Date,
): TrustFile {
  const next: TrustFile = {
    version: TRUST_VERSION,
    trusted: { ...trust.trusted },
  };
  const base: TrustedServer = {
    fingerprint: computeFingerprint(server),
    transport: server.transport,
    approvedAt: now.toISOString(),
  };
  if (server.transport === "stdio") {
    next.trusted[server.id] = { ...base, approvedCommand: approvedCommandFor(server) };
  } else {
    next.trusted[server.id] = { ...base, approvedUrl: server.url };
  }
  return next;
}

/** 撤销信任（移除条目）；不存在时幂等。 */
export function untrustServer(id: string, trust: TrustFile): TrustFile {
  if (!(id in trust.trusted)) return trust;
  const next: TrustFile = { version: TRUST_VERSION, trusted: { ...trust.trusted } };
  delete next.trusted[id];
  return next;
}

/** 原子-ish 写入信任文件（read-modify-write 由 facade 串行化）。 */
export function writeTrustFile(workspaceRoot: string, trust: TrustFile): void {
  const path = trustFilePath(workspaceRoot);
  try {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true });
    // 第二道防线：确保 local/ 不会被误提交（信任决定跟人走，不跟仓库走）。
    ensureLocalDirGitIgnored(dir);
    writeFileSync(path, `${JSON.stringify(trust, null, 2)}\n`, "utf8");
  } catch (error) {
    throw new WarpcodeError(
      `Failed to write MCP trust file at ${path}: ${(error as Error).message}`,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

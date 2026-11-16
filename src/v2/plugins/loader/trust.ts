/**
 * 插件信任门：trust.json 的读写与"产物 hash 是否被信任"判定。
 *
 * 信任记录绑定 esbuild 构建产物的 sha256（不是入口源文件）：bundle 实际包含整个
 * 插件目录，绑定"实际执行的代码"才能让附属文件改动也触发重新询问（stage §12.5）。
 * 权限位对齐 v1 auth store：写盘后强制 0600，本机单用户下防止其他账号读取。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { PermissionResponse } from "../../contract/commands.js";
import type { ToolRiskLevel } from "../../contract/qi.js";

/** 单条信任记录；trustedAt 仅作审计信息，不参与判定。 */
export interface TrustRecord {
  artifactHash: string;
  trustedAt: string;
}

/** trust.json 形状：插件名 → 信任记录。 */
export type TrustStore = Record<string, TrustRecord>;

/**
 * 权限询问入参判别联合（α3 加宽）。
 *
 * - plugin_trust：loader 的 file 插件信任确认（α2 唯一用户），绑构建产物 hash；
 * - tool_confirm：工具脉权限经的副作用确认，risk 只可能是需要询问人的两级
 *   （read_only 自动放行、dangerous 硬拒绝，都不会进询问回路）。
 * 两类询问共用同一个 PermissionGate 回路与 respondPermission 指令，靠 kind 区分。
 */
export type PermissionPrompt =
  | { kind: "plugin_trust"; plugin: string; hash: string }
  | {
      kind: "tool_confirm";
      /** 待确认的工具名（如 bash）。 */
      tool: string;
      risk: Extract<ToolRiskLevel, "workspace_write" | "network_or_external">;
      /** 问句标题（短），由工具或权限针生成，网关不认识工具语法。 */
      title: string;
      /** 问句详情（如完整 bash 命令、入参 JSON）。 */
      detail: string;
    };

/**
 * 权限询问网关：loader 与工具脉权限针只依赖这个窄接口，真实实现（5 分钟超时、
 * requestId 配对、abort 兜底）在 runtime 层的 PermissionGate 落地，单测注入假实现。
 */
export interface PermissionRequester {
  request(prompt: PermissionPrompt, signal?: AbortSignal): Promise<PermissionResponse>;
}

const SECURE_MODE = 0o600;

export class TrustGate {
  constructor(private readonly trustFile: string) {}

  /** 记录存在且 hash 与当前构建产物一致才视为受信任；缺失/hash 漂移都返回 false。 */
  isTrusted(name: string, artifactHash: string): boolean {
    return this.load()[name]?.artifactHash === artifactHash;
  }

  /** 写入（或覆盖）信任记录并收敛文件权限。 */
  recordTrust(name: string, artifactHash: string): void {
    const store = this.load();
    store[name] = {
      artifactHash,
      trustedAt: new Date().toISOString(),
    };
    mkdirSync(dirname(this.trustFile), { recursive: true });
    // 先写内容再 chmod：writeFileSync 受 umask 影响，显式 chmod 才能保证 0600。
    writeFileSync(this.trustFile, `${JSON.stringify(store, null, 2)}\n`, "utf8");
    chmodSync(this.trustFile, SECURE_MODE);
  }

  /** 读盘；文件缺失视空存储，文件损坏 loud fail（安全文件不可静默忽略）。 */
  private load(): TrustStore {
    if (!existsSync(this.trustFile)) return {};
    const text = readFileSync(this.trustFile, "utf8");
    if (text.trim() === "") return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(
        `信任记录损坏（${this.trustFile}）：不是合法 JSON，请修复或删除后重试`,
        { cause: error },
      );
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`信任记录形状非法（${this.trustFile}）：顶层必须是对象`);
    }
    return parsed as TrustStore;
  }
}

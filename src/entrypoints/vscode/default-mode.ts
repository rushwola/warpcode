/**
 * 同步读取项目默认 PermissionMode。
 *
 * 入口层不能直接 import 内核的 `permissions/config.ts`（边界检查禁止），
 * 而 runtime 又是懒加载的——首次发消息前没有 AgentRuntime 实例，也就
 * 拿不到当前 mode。为了让 webview 在初始渲染时就能显示 mode 选择器，
 * 这里以最小成本同步读一次 `.warpcode/config.json` 的 permissions.defaultMode。
 *
 * 与内核保持一致的行为：
 * - 文件不存在 / 字段缺省 → 返回 "default"（DEFAULT_PERMISSION_POLICY.mode）
 * - 文件存在但字段值非法 → 静默回退 "default"，不阻断 UI；
 *   真正严格的校验仍由内核 loadPermissionPolicy() 负责，届时会报错。
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { PermissionMode } from "../../runtime/types.js";

/**
 * 合法的默认 mode 集合，必须与内核 `readMode()`（permissions/config.ts）
 * 保持一致。`plan` 不允许作为默认 mode——它是运行时临时切换用的。
 */
const VALID_DEFAULT_MODES: ReadonlySet<PermissionMode> = new Set([
  "default",
  "acceptEdits",
  "bypassPermissions",
  "dontAsk",
]);

/**
 * 读取给定 workspace root 下配置的默认 PermissionMode。
 *
 * @param cwd workspace 根目录（必须由调用方保证已经处理好 fallback）
 */
export function readDefaultPermissionMode(cwd: string): PermissionMode {
  const configPath = path.join(cwd, ".warpcode", "config.json");

  if (!existsSync(configPath)) {
    return "default";
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
  } catch {
    // JSON 损坏的情况交给内核在真正启动时报错；UI 先用默认值。
    return "default";
  }

  if (!isRecord(parsed) || !isRecord(parsed.permissions)) {
    return "default";
  }

  const candidate = parsed.permissions.defaultMode;
  if (typeof candidate === "string" && VALID_DEFAULT_MODES.has(candidate as PermissionMode)) {
    return candidate as PermissionMode;
  }

  return "default";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

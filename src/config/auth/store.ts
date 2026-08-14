/**
 * auth.json 密钥存储。
 *
 * 路径固定 ~/.warpcode/auth.json，权限强制 0600（rw-------）。这是一个纯 JSON 文件
 * （不支持注释，与 warpcode.jsonc 不同）。
 *
 * 安全约束：
 * - 写入后强制 chmod 0600；若文件已存在但权限比 0600 宽松（组/其他可读），读取时拒绝
 *   并报错——防止用户误把它放进同步盘共享或误改权限导致泄漏。
 * - v0.21 只读写 `api_key` 类型；`oauth` 分支仅在类型层预留，store 不主动写入。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { WarpcodeError } from "../../utils/errors.js";
import { authFilePath } from "../paths.js";
import type { AuthFile, Credential } from "./types.js";

const AUTH_VERSION = 1 as const;
/** 0600：仅所有者可读写。 */
const SECURE_MODE = 0o600;
/** 组/其他位的掩码：任何一位被置都说明权限过宽。 */
const GROUP_OTHER_MASK = 0o077;

/** 读取并校验 auth.json；文件不存在时返回空结构。 */
export function readAuthFile(path: string = authFilePath()): AuthFile {
  if (!existsSync(path)) {
    return { version: AUTH_VERSION, credentials: {} };
  }

  assertSecurePermissions(path);

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new WarpcodeError(`Invalid auth.json: ${message}`, {
      hint: "The file is corrupted. Re-add your keys with `warpcode config set-key`.",
    });
  }

  return validateAuthFile(raw, path);
}

/** 写入一个 api_key 凭证（read-modify-write），强制 0600。 */
export function setCredential(id: string, key: string, path: string = authFilePath()): void {
  if (!id || id.trim() === "") {
    throw new WarpcodeError("Credential id must be a non-empty string.");
  }
  if (!key || key.trim() === "") {
    throw new WarpcodeError("API key must be a non-empty string.");
  }

  const auth = readAuthFile(path);
  auth.credentials[id] = { type: "api_key", key: key.trim() };
  writeAuthFile(auth, path);
}

/** 删除一个凭证；id 不存在时静默成功（幂等）。 */
export function unsetCredential(id: string, path: string = authFilePath()): void {
  const auth = readAuthFile(path);
  if (id in auth.credentials) {
    delete auth.credentials[id];
    writeAuthFile(auth, path);
  }
}

/** 返回所有凭证 id（不回传密钥明文）。 */
export function listCredentialIds(path: string = authFilePath()): string[] {
  return Object.keys(readAuthFile(path).credentials);
}

/** 取某个凭证；只返回 api_key 的明文，oauth 分支在 v0.21 不被消费。 */
export function getApiKey(id: string, path: string = authFilePath()): string | undefined {
  const credential = readAuthFile(path).credentials[id];
  if (credential?.type === "api_key") {
    return credential.key;
  }
  return undefined;
}

/** 完整写入 auth.json 并 chmod 0600。 */
function writeAuthFile(auth: AuthFile, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  // 先写内容再 chmod；writeFileSync 默认受 umask 影响，显式 chmod 收敛到 0600。
  writeFileSync(path, `${JSON.stringify(auth, null, 2)}\n`, { encoding: "utf8", mode: SECURE_MODE });
  chmodSync(path, SECURE_MODE);
}

/**
 * 权限检查：POSIX 下组/其他任何权限位被置都视为过宽并拒绝读取。
 * Windows 下 chmod 只切换只读位，stat.mode 的组/其他位无意义，跳过检查。
 */
function assertSecurePermissions(path: string): void {
  if (process.platform === "win32") return;

  const mode = statSync(path).mode & 0o777;
  if (mode & GROUP_OTHER_MASK) {
    throw new WarpcodeError(
      `Refusing to read ${path}: permissions are ${mode.toString(8)} but must be 600.`,
      {
        hint: `Run 'chmod 600 ${path}' to restrict access, or delete the file and re-add keys with 'warpcode config set-key'.`,
      },
    );
  }
}

function validateAuthFile(raw: unknown, path: string): AuthFile {
  if (!isRecord(raw)) {
    throw new WarpcodeError(`Invalid auth.json: expected a JSON object.`);
  }
  if (raw.version !== AUTH_VERSION) {
    throw new WarpcodeError(
      `Invalid auth.json: unsupported version ${String(raw.version)} (expected ${AUTH_VERSION}).`,
    );
  }
  if (!isRecord(raw.credentials)) {
    throw new WarpcodeError(`Invalid auth.json: "credentials" must be an object.`);
  }

  const credentials: Record<string, Credential> = {};
  for (const [id, value] of Object.entries(raw.credentials)) {
    credentials[id] = validateCredential(value, `${path}#${id}`);
  }

  return { version: AUTH_VERSION, credentials };
}

function validateCredential(value: unknown, where: string): Credential {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new WarpcodeError(`Invalid credential at ${where}: expected an object with a "type".`);
  }

  if (value.type === "api_key") {
    if (typeof value.key !== "string" || value.key.trim() === "") {
      throw new WarpcodeError(`Invalid credential at ${where}: api_key requires a non-empty "key".`);
    }
    return { type: "api_key", key: value.key };
  }

  if (value.type === "oauth") {
    // v0.21 仅 schema 预留：能解析通过即可，不做任何运行时消费。
    if (typeof value.access !== "string") {
      throw new WarpcodeError(`Invalid credential at ${where}: oauth requires an "access" string.`);
    }
    return {
      type: "oauth",
      access: value.access,
      ...(typeof value.refresh === "string" ? { refresh: value.refresh } : {}),
      ...(typeof value.expiresAt === "string" ? { expiresAt: value.expiresAt } : {}),
    };
  }

  throw new WarpcodeError(`Invalid credential at ${where}: unknown type "${value.type}".`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

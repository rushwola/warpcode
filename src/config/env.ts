/**
 * 多级 .env 加载（v0.21：仅保留文件加载副作用）。
 *
 * 优先级（从高到低）：
 *   1. 真实 shell 环境变量（process.env 已有值，永远不被文件覆盖）
 *   2. <cwd>/.env（项目级）
 *   3. ~/.warpcode/.env（用户全局兜底）
 *
 * v0.21 起 .env 降级为"密钥兜底 + 环境覆盖通道"：结构化主配置在 warpcode.jsonc，
 * 密钥在 auth.json。本模块只负责把两级 .env 文件解析进 process.env，供
 * src/config/loader.ts 读取 WARPCODE_MODEL / WARPCODE_API_KEY_<ID> 等覆盖项。
 * 不再导出 loadEnv()/WarpcodeEnv——配置真相源是 loadConfig()。
 *
 * 这段加载逻辑是模块级副作用，必须在任何读 process.env 的配置代码之前 import
 * （loader.ts 顶部 import 本文件即可保证顺序）。
 */
import dotenv from "dotenv";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function parseEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  try {
    return dotenv.parse(readFileSync(path));
  } catch {
    // 读不到/解析失败的 .env 不阻塞启动：当作不存在，由 loader/schema 给清晰错误。
    return {};
  }
}

const globalEnvFile = parseEnvFile(join(homedir(), ".warpcode", ".env"));
const projectEnvFile = parseEnvFile(join(process.cwd(), ".env"));
// 项目级覆盖全局级；两者都不覆盖真实 shell 环境变量。
for (const [key, value] of Object.entries({ ...globalEnvFile, ...projectEnvFile })) {
  if (process.env[key] === undefined) {
    process.env[key] = value;
  }
}

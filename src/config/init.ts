/**
 * 首次启动模板生成。
 *
 * 为没有任何配置的新用户生成一份最小合法的 warpcode.jsonc。模板刻意保持最小：
 * 只给 $schema、空 model、空 providers——具体 provider/model/key 由用户随后通过
 * `warpcode config set-key` 或 VSCode 设置页填写。
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { WarpcodeError } from "../utils/errors.js";

export type InitConfigOptions = {
  /** true 写全局 ~/.warpcode/warpcode.jsonc；否则写项目级。 */
  global?: boolean;
  /** 已存在时是否覆盖。 */
  force?: boolean;
};

/**
 * 最小模板内容（JSONC，含注释引导）。
 *
 * 注意：model 字段以注释形式给出示例而不写空串——schema 要求 model 是非空字符串，
 * 写 "" 会让模板自身校验失败、bootstrap 无法加载。注释掉后 model 处于"未设置"状态，
 * schema 通过，由 bootstrap/preflight 给出"未配置 model"的明确引导。
 */
export const CONFIG_TEMPLATE = `{
  // JSON schema：给编辑器（VSCode）提供补全和校验。
  "$schema": "https://warpcode.dev/schemas/warpcode.json",

  // 默认模型，"provider/model" 引用语法。取消下面注释并填入你的模型：
  //   "openai/gpt-4o"、"openrouter/openai/gpt-5"（modelId 自身可含 /）
  // "model": "provider/model-id",

  // Provider 注册表。内置 provider 写空对象即可启用 catalog 默认值，
  // 再用 \`warpcode config set-key <id>\` 或 VSCode 设置页填入密钥。
  "providers": {}
}
`;

/**
 * 把模板写到目标路径。
 *
 * @returns 写入的文件路径；已存在且未 force 时抛错（幂等保护，避免覆盖用户配置）。
 */
export function writeConfigTemplate(path: string, options: InitConfigOptions = {}): string {
  if (existsSync(path) && !options.force) {
    throw new WarpcodeError(`Config file already exists: ${path}`, {
      hint: "Use --force to overwrite.",
    });
  }

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, CONFIG_TEMPLATE, { encoding: "utf8", mode: 0o644 });
  return path;
}

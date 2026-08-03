/**
 * .env 文件原地更新工具。
 *
 * 只更新我们认识的 key，不认识的 key、注释、空行、格式（引号、空格）
 * 都尽量原样保留，避免"保存配置把其他配置项弄丢了"。
 *
 * 写入采用"先写 .tmp 再 rename"的原子方式，防止写一半文件损坏。
 *
 * 支持的行格式：
 *   KEY=VALUE
 *   KEY = VALUE
 *   KEY="VALUE"
 *   KEY='VALUE'
 *   export KEY=VALUE
 *   # comment
 *   // comment
 *   （空行）
 *
 * 如果 value 包含特殊字符（空格、引号、$、换行等），写回时会加双引号
 * 并做必要的转义。
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

/**
 * 匹配 .env 文件中一行有效的 KEY=VALUE 声明。
 *
 * 捕获组：
 *   1. 前缀（export 关键字 + 前后空白，用于保留格式）
 *   2. key 名称
 *   3. 等号周围的内容（等号 + 前后空格 + 可选的引号起始）
 *   4. 值（不含引号）
 *   5. 结尾引号 + 行尾注释/空白
 *
 * 这个正则故意写得保守一些：只匹配我们能安全重写的简单行，
 * 复杂格式（多行值、变量插值等）原样保留不动。
 */
const ENV_LINE_RE = /^(\s*(?:export\s+)?)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(["'])?(.*?)(\3)?\s*$/;

/**
 * 判断一个字符串作为 .env value 是否需要加引号。
 *
 * 包含以下情况时需要加双引号：
 * - 空字符串
 * - 含空格、制表符
 * - 含引号
 * - 含 #（行内注释起始符）
 * - 首末有空白字符
 */
function needsQuoting(value: string): boolean {
  if (value === "") return true;
  if (/[\s"']/.test(value)) return true;
  if (value.startsWith("#")) return true;
  return false;
}

/**
 * 把 value 转成可以安全放进双引号里的字符串。
 * 转义 $、`、"、\、换行符。
 */
function escapeDoubleQuoted(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/`/g, "\\`")
    .replace(/\n/g, "\\n");
}

/**
 * 原地更新 .env 文件中的若干 key。
 *
 * @param path .env 文件路径
 * @param updates 要更新的 key-value 映射；值为 null 或空字符串表示删除该 key
 */
export function updateDotEnvFile(
  path: string,
  updates: Record<string, string | null | undefined>,
): void {
  // 过滤掉 undefined 的 key（只处理显式传进来的）
  const effectiveUpdates: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(updates)) {
    if (v === undefined) continue;
    effectiveUpdates[k] = v;
  }

  // 没有需要更新的，直接返回
  if (Object.keys(effectiveUpdates).length === 0) return;

  // 读原文件
  let original = "";
  if (existsSync(path)) {
    try {
      original = readFileSync(path, "utf8");
      // 去掉 BOM
      if (original.charCodeAt(0) === 0xfeff) {
        original = original.slice(1);
      }
    } catch {
      // 读不到就当空文件处理，后面重建
      original = "";
    }
  }

  // 记录哪些 key 已经被处理过了（处理重复 key 时全部更新）
  const remainingKeys = new Set(Object.keys(effectiveUpdates));

  const lines = original.split(/\r?\n/);
  const outputLines: string[] = [];

  for (const line of lines) {
    const match = line.match(ENV_LINE_RE);
    if (!match) {
      // 不是标准的 KEY=VALUE 行（注释、空行、格式复杂的行）→ 原样保留
      outputLines.push(line);
      continue;
    }

    const prefix = match[1] ?? ""; // 如 "export " 或 ""
    const key = match[2];
    const openQuote = match[3] ?? ""; // '"' 或 "'" 或 ""
    const oldValue = match[4] ?? "";
    const closeQuote = match[5] ?? ""; // '"' 或 "'" 或 ""

    if (!(key in effectiveUpdates)) {
      // 不是我们要更新的 key → 原样保留
      outputLines.push(line);
      continue;
    }

    const newValue = effectiveUpdates[key];

    // 值为空或 null → 删除这一行
    if (newValue === null || newValue === "") {
      remainingKeys.delete(key);
      continue; // 跳过，不写进输出
    }

    // 决定新值的写法
    let newValueStr: string;
    if (needsQuoting(newValue) || openQuote === '"') {
      // 需要加引号，或者原来就是双引号 → 用双引号
      newValueStr = `"${escapeDoubleQuoted(newValue)}"`;
    } else if (openQuote === "'") {
      // 原来就是单引号且值里没有单引号 → 保持单引号风格
      // 如果值里有单引号，就改用双引号
      if (newValue.includes("'")) {
        newValueStr = `"${escapeDoubleQuoted(newValue)}"`;
      } else {
        newValueStr = `'${newValue}'`;
      }
    } else {
      // 原来没引号且值不需要引号 → 不加引号
      newValueStr = newValue;
    }

    // 拼新行：尽量保留原格式（prefix、等号周围空格）
    // 简化处理：用 prefix + key + "=" + newValue
    outputLines.push(`${prefix}${key}=${newValueStr}`);
    remainingKeys.delete(key);
    // 不 break —— 继续处理后面的重复 key
  }

  // 把原文件末尾的"最后一行是否有换行"信息也保留
  // original 以换行结尾 → output 也加换行
  const endsWithNewline = original === "" || original.endsWith("\n");

  // 剩余的 key（文件里没有，需要追加）
  if (remainingKeys.size > 0) {
    // 如果文件最后一行不是空行且不是空文件，先加一行空行分隔一下
    if (outputLines.length > 0 && outputLines[outputLines.length - 1] !== "") {
      outputLines.push("");
    }
    for (const key of remainingKeys) {
      const value = effectiveUpdates[key];
      if (value === null || value === "") continue;
      const valueStr = needsQuoting(value)
        ? `"${escapeDoubleQuoted(value)}"`
        : value;
      outputLines.push(`${key}=${valueStr}`);
    }
  }

  let output = outputLines.join("\n");
  if (endsWithNewline && !output.endsWith("\n")) {
    output += "\n";
  }

  // 确保目录存在
  const dir = dirname(path);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  // 原子写入：写 .tmp → rename
  const tmpPath = `${path}.tmp`;
  try {
    writeFileSync(tmpPath, output, "utf8");
    renameSync(tmpPath, path);
  } catch (err) {
    // 失败时清理 .tmp
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * 解析 .env 文件，返回 key-value 映射。
 *
 * 这是一个简化版的 dotenv.parse，用于不需要完整 dotenv 依赖的场景。
 * 如果项目里已经有 dotenv，直接用 dotenv.parse 也行。
 * 这里提供一个独立实现，避免不必要的依赖。
 */
export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.replace(/^﻿/, "").split(/\r?\n/);

  for (const line of lines) {
    const match = line.match(ENV_LINE_RE);
    if (!match) continue;
    const key = match[2];
    let value = match[4] ?? "";
    // 去掉引号里的转义（简单处理）
    const openQuote = match[3];
    if (openQuote === '"') {
      value = value
        .replace(/\\n/g, "\n")
        .replace(/\\\$/g, "$")
        .replace(/\\`/g, "`")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    }
    // 单引号里的内容不转义
    result[key] = value;
  }

  return result;
}

/**
 * 插件清单与装配清单的类型及严格校验。
 *
 * 两份清单分工：
 * - plugin.json：随插件目录走、给机器读的纯 JSON（不许注释），描述单个 file 插件；
 * - assembly.jsonc：项目装配单（允许注释/尾逗号），只含插件引用数组，顺序即 mount 顺序。
 *
 * 手写校验而非引 zod：α2 结构极小，依赖最小化原则；严格拒绝未知字段（错误带 JSON
 * 路径），防 typo 静默——风格对齐 v1 config/schema 与 v2 config 脏腑的 parseJsonc。
 */
import { parse, printParseErrorCode } from "jsonc-parser";
import type { ParseError } from "jsonc-parser";

/** `.warpcode/plugins/<name>/plugin.json` 的形状。 */
export interface PluginManifest {
  name: string;
  version?: string;
  /** 入口相对插件目录的文件名；缺省 index.ts。 */
  entry?: string;
  /**
   * β3 新增：client 半入口（相对插件目录，通常是 client/index.tsx）。
   * 省略表示纯 host 插件；存在时 loader 追加一次 browser 平台构建，
   * 产物与 host 半合并计算联合信任 hash，网页以沙箱 iframe 加载。
   */
  clientEntry?: string;
  description?: string;
}

/** assembly.jsonc 里的单条插件引用。 */
export interface AssemblyEntry {
  /** builtin:<id> 走内置 thunk；file:<name> 走 .warpcode/plugins/<name>/。 */
  ref: string;
  /** 缺省视为 true；false = 清单存在但本次装配跳过。 */
  enabled?: boolean;
  /** α2 校验通过但不消费，β4 部件参数化再启用。 */
  config?: Record<string, unknown>;
}

/** 装配清单解析结果。 */
export interface AssemblyManifest {
  plugins: AssemblyEntry[];
}

const PLUGIN_MANIFEST_KEYS = new Set(["name", "version", "entry", "clientEntry", "description"]);
const ASSEMBLY_ENTRY_KEYS = new Set(["ref", "enabled", "config"]);

/** 插件名同时是目录名，必须封死路径穿越与分隔符。 */
const SAFE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 严格对象检查：非对象直接抛错，错误消息带 JSON 路径。 */
function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error(`${path} 必须是对象`);
  }
  return value;
}

/** 未知字段检查：schema 外的任何 key 都是 typo 风险，报错带路径与合法字段清单。 */
function assertKnownKeys(obj: Record<string, unknown>, allowed: Set<string>, path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`${path}.${key}：未知字段；合法字段：[${[...allowed].join(", ")}]`);
    }
  }
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${path} 必须是非空字符串`);
  }
  return value;
}

/** 校验插件名（同时用于 file:<name> 与 plugin.json 的 name）。 */
export function assertSafePluginName(name: string, path: string): void {
  if (!SAFE_NAME_PATTERN.test(name) || name === "." || name === ".." || name.includes("..")) {
    throw new Error(
      `${path}：插件名只允许字母数字、点、下划线、连字符且不得以点开头，收到 "${name}"`,
    );
  }
}

/**
 * 解析 plugin.json（纯 JSON，注释非法）。
 * 入参是已读入的文本，IO 由调用方负责，保持本函数纯逻辑可测。
 */
export function parsePluginManifest(text: string): PluginManifest {
  const raw = parseStrictJson(text, "plugin.json");
  const obj = requireObject(raw, "plugin.json");
  assertKnownKeys(obj, PLUGIN_MANIFEST_KEYS, "plugin.json");

  const manifest: PluginManifest = { name: requireString(obj.name, "plugin.json.name") };
  assertSafePluginName(manifest.name, "plugin.json.name");

  if (obj.version !== undefined) manifest.version = requireString(obj.version, "plugin.json.version");
  if (obj.entry !== undefined) manifest.entry = requireString(obj.entry, "plugin.json.entry");
  if (obj.clientEntry !== undefined) {
    manifest.clientEntry = requireString(obj.clientEntry, "plugin.json.clientEntry");
  }
  if (obj.description !== undefined) {
    manifest.description = requireString(obj.description, "plugin.json.description");
  }
  return manifest;
}

/** 解析 assembly 引用的 ref，返回来源与受控的名字；非法前缀/名字直接抛错。 */
export function parseRef(ref: string, path: string): { kind: "builtin" | "file"; name: string } {
  const separator = ref.indexOf(":");
  if (separator <= 0) {
    throw new Error(`${path}：ref 必须是 "builtin:<id>" 或 "file:<name>" 形状，收到 "${ref}"`);
  }
  const kind = ref.slice(0, separator);
  const name = ref.slice(separator + 1);
  if (kind !== "builtin" && kind !== "file") {
    throw new Error(`${path}：ref 来源只允许 builtin/file，收到 "${kind}"`);
  }
  assertSafePluginName(name, path);
  return { kind, name };
}

/**
 * 解析 assembly.jsonc（JSONC：注释与尾逗号合法）。
 * 语法错误转带行列号的普通 Error，风格与 core-zang config 脏腑一致。
 */
export function parseAssemblyManifest(text: string, sourceLabel = "assembly.jsonc"): AssemblyManifest {
  const errors: ParseError[] = [];
  const parsed = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    const details = errors.map((e) => {
      // ParseError 只给 offset，自己数换行定位行列。
      let line = 1;
      let column = 1;
      for (let i = 0; i < e.offset && i < text.length; i += 1) {
        if (text[i] === "\n") {
          line += 1;
          column = 1;
        } else {
          column += 1;
        }
      }
      return `  - ${sourceLabel}:${line}:${column}: ${printParseErrorCode(e.error)}`;
    });
    throw new Error(`装配清单 JSONC 语法错误：\n${details.join("\n")}`);
  }

  const root = requireObject(parsed, sourceLabel);
  if (!Array.isArray(root.plugins)) {
    throw new Error(`${sourceLabel}.plugins 必须是数组`);
  }

  const plugins: AssemblyEntry[] = root.plugins.map((rawEntry, index) => {
    const path = `${sourceLabel}.plugins[${index}]`;
    const entry = requireObject(rawEntry, path);
    assertKnownKeys(entry, ASSEMBLY_ENTRY_KEYS, path);

    const ref = requireString(entry.ref, `${path}.ref`);
    parseRef(ref, `${path}.ref`); // 仅做形状校验，解析结果由加载器复用。

    const result: AssemblyEntry = { ref };
    if (entry.enabled !== undefined) {
      if (typeof entry.enabled !== "boolean") {
        throw new Error(`${path}.enabled 必须是布尔值`);
      }
      result.enabled = entry.enabled;
    }
    if (entry.config !== undefined) {
      // α2 只校验形状不消费内容；null 不接受（要表达空配置就省略字段）。
      result.config = requireObject(entry.config, `${path}.config`);
    }
    return result;
  });

  // 顶层除 plugins 外的字段同样严格拒绝。
  for (const key of Object.keys(root)) {
    if (key !== "plugins") {
      throw new Error(`${sourceLabel}.${key}：未知字段；装配清单 α2 只允许 plugins`);
    }
  }

  return { plugins };
}

/** 纯 JSON 解析（plugin.json 不接受注释）；语法错误给行列号。 */
function parseStrictJson(text: string, sourceLabel: string): unknown {
  const errors: ParseError[] = [];
  const parsed = parse(text, errors, { allowTrailingComma: false, disallowComments: true });
  if (errors.length > 0) {
    const details = errors.map((e) => {
      let line = 1;
      let column = 1;
      for (let i = 0; i < e.offset && i < text.length; i += 1) {
        if (text[i] === "\n") {
          line += 1;
          column = 1;
        } else {
          column += 1;
        }
      }
      return `  - ${sourceLabel}:${line}:${column}: ${printParseErrorCode(e.error)}`;
    });
    throw new Error(`插件清单 JSON 语法错误：\n${details.join("\n")}`);
  }
  return parsed;
}

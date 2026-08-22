import { WarpcodeError } from "../utils/errors.js";
import { parseScope } from "../references/resolve.js";
import { walkReferenceFiles } from "../references/walk.js";
import { MAX_GLOB_MATCHES } from "./limits.js";
import type { JsonSchema, ToolDefinition, ToolResult } from "./types.js";

export type GlobInput = {
  pattern: string;
  /**
   * v1.2.2：跨根 glob。
   *
   * - "workspace"（缺省）：只在 workspace 内匹配
   * - "all"：workspace + 所有已 attach reference，reference 命中以 `@<name>/` 前缀返回
   * - "reference:<name>"：只在指定 reference 内匹配
   *
   * 与 find_file 的差异：find_file 用 fzf 模糊匹配文件名（你只记得部分字母）；glob 用
   * 显式 glob pattern（你确定路径长什么样）。跨 reference 时的语义保持一致。
   */
  scope?: string;
};

export const globInputSchema: JsonSchema = {
  type: "object",
  properties: {
    pattern: {
      type: "string",
      description: "Glob pattern to match files, such as **/*.ts or src/**/*.ts.",
    },
    scope: {
      type: "string",
      description:
        "Where to search: \"workspace\" (default), \"all\" (workspace + every attached reference), or \"reference:<name>\".",
    },
  },
  required: ["pattern"],
  additionalProperties: false,
};

/**
 * 按路径模式查找 workspace 内文件。
 *
 * v0.3 刻意不引入 fast-glob，而是实现最小 glob 子集，让 workspace 遍历、忽略目录和
 * 输出截断这些 harness 机制保持透明可读。
 *
 * v1.2.2 起支持 scope 字段跨 reference 根搜索——reference 目录是外部 SDK / 共享规范的
 * 只读快照，路径以 `@<name>/` 前缀返回，模型可直接喂给 read_file。
 */
export const globTool: ToolDefinition<GlobInput> = {
  name: "glob",
  description:
    "Find files by a small glob pattern (e.g. **/*.ts). By default searches the workspace; " +
    "pass scope=\"all\" to also include attached references (read-only external directories), " +
    "or scope=\"reference:<name>\" to search inside a single reference. " +
    "Reference matches are prefixed with \"@<name>/\".",
  inputSchema: globInputSchema,
  isReadOnly: true,
  isConcurrencySafe: true,

  async run(input, context): Promise<ToolResult> {
    const parsed = parseGlobInput(input);
    const matcher = compileGlobPattern(parsed.pattern);
    const refRoots = context.workspace.getReferenceRoots?.() ?? new Map<string, string>();
    const parsedScope = parseScope(parsed.scope, refRoots);
    if (parsedScope.kind === "invalid") {
      throw new WarpcodeError(`glob ${parsedScope.reason}`);
    }

    /**
     * 多根 glob：每个根跑一遍 walk → matcher → push。MAX_GLOB_MATCHES 是跨所有根的总上限——
     * 单根截断会让其他根看不到结果，这与"先工作区、再 reference"的直觉一致。
     */
    const matches: string[] = [];
    let truncated = false;

    /**
     * 跨根收集器：把每个根的 walk 统一为同一形态 AsyncIterable{outputPath, barePath}。
     * workspace 走 walkFiles (prefix 空)；reference 走 walkReferenceFiles (prefix "@name/")。
     * glob pattern 匹配每个文件在自己根内的相对路径——reference 命中的 @sdk/auth.ts
     * 应该和 workspace 的 auth.ts 一样能匹配双星斜杠 auth.ts。所以拆 prefix 后只对 barePath test()。
     */
    async function* rootStreams(): AsyncIterable<{ outputPath: string; barePath: string }> {
      if (parsedScope.kind === "workspace" || parsedScope.kind === "all") {
        for await (const file of context.workspace.walkFiles()) {
          yield { outputPath: file.path, barePath: file.path };
        }
      }
      if (parsedScope.kind === "all") {
        for (const [refName, absDir] of refRoots) {
          if (!absDir) continue;
          for await (const file of walkReferenceFiles(absDir, refName)) {
            // file.path = "@<refName>/<relPath>"，barePath 是去掉前缀的 relPath。
            yield { outputPath: file.path, barePath: stripRefPrefix(file.path, refName) };
          }
        }
      } else if (parsedScope.kind === "reference") {
        const absDir = refRoots.get(parsedScope.refName);
        if (!absDir) {
          throw new WarpcodeError(`reference "${parsedScope.refName}" is not available (absDir missing)`);
        }
        for await (const file of walkReferenceFiles(absDir, parsedScope.refName)) {
          yield { outputPath: file.path, barePath: stripRefPrefix(file.path, parsedScope.refName) };
        }
      }
    }

    for await (const { outputPath, barePath } of rootStreams()) {
      if (!matcher.test(barePath)) {
        continue;
      }
      matches.push(outputPath);
      if (matches.length >= MAX_GLOB_MATCHES) {
        truncated = true;
        break;
      }
    }

    const lines = [...matches].sort();

    if (truncated) {
      lines.unshift(`Result truncated: showing first ${MAX_GLOB_MATCHES} matches.`);
    }

    return {
      content: lines.length > 0 ? lines.join("\n") : "No files matched.",
      metadata: {
        pattern: parsed.pattern,
        scope: parsedScope.kind === "reference" ? `reference:${parsedScope.refName}` : parsedScope.kind,
        matchCount: matches.length,
        truncated,
      },
    };
  },
};

/**
 * 将 v0.3 支持的最小 glob 子集编译成正则。
 *
 * 支持范围：
 * - `*`：匹配单个路径片段内的任意字符。
 * - `**`：匹配零个或多个路径片段。
 * - 其他字符按字面量匹配。
 *
 * 不支持复杂 glob 语法时直接报错，避免模型以为工具完成了正确搜索但其实语义不一致。
 */
export function compileGlobPattern(pattern: string): RegExp {
  validateGlobPattern(pattern);

  const normalizedPattern = pattern.replaceAll("\\", "/");
  const segments = normalizedPattern.split("/");
  let regex = "^";

  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    const isLast = index === segments.length - 1;

    if (segment === "**") {
      regex += isLast ? "(?:.*)?" : "(?:[^/]+/)*";
      continue;
    }

    regex += compileGlobSegment(segment);

    if (!isLast) {
      regex += "/";
    }
  }

  regex += "$";
  return new RegExp(regex);
}

function parseGlobInput(input: GlobInput): { pattern: string; scope?: string } {
  if (typeof input.pattern !== "string" || input.pattern.trim() === "") {
    throw new WarpcodeError("glob requires a non-empty string pattern.");
  }
  if (input.scope !== undefined && (typeof input.scope !== "string" || input.scope.trim() === "")) {
    throw new WarpcodeError("glob scope must be a non-empty string when provided.");
  }

  return {
    pattern: input.pattern,
    scope: input.scope?.trim(),
  };
}

function validateGlobPattern(pattern: string): void {
  if (/[?\[\]{}]/u.test(pattern)) {
    throw new WarpcodeError("glob only supports * and ** patterns in v0.3.");
  }
}

function compileGlobSegment(segment: string): string {
  let output = "";

  for (const char of segment) {
    output += char === "*" ? "[^/]*" : escapeRegex(char);
  }

  return output;
}

function escapeRegex(char: string): string {
  return char.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

/**
 * 从 reference 命中路径里去掉 "@<name>/" 前缀，得到 bare 相对路径。
 *
 * walkReferenceFiles 一定 yield `@<refName>/...` 形态，所以 prefix 一定存在；
 * 但为了代码稳健（如果未来 caller 传非 prefixed path），不在前面则原样返回。
 */
function stripRefPrefix(path: string, refName: string): string {
  const prefix = `@${refName}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

import { LoopForgeError } from "../utils/errors.js";
import { MAX_GLOB_MATCHES } from "./limits.js";
import type { JsonSchema, ToolDefinition, ToolResult } from "./types.js";

export type GlobInput = {
  pattern: string;
};

export const globInputSchema: JsonSchema = {
  type: "object",
  properties: {
    pattern: {
      type: "string",
      description: "Glob pattern to match files inside the workspace, such as **/*.ts or src/**/*.ts.",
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
 */
export const globTool: ToolDefinition<GlobInput> = {
  name: "glob",
  description: "Find files in the workspace by a small glob pattern such as **/*.ts.",
  inputSchema: globInputSchema,
  isReadOnly: true,
  isConcurrencySafe: true,

  async run(input, context): Promise<ToolResult> {
    const parsed = parseGlobInput(input);
    const matcher = compileGlobPattern(parsed.pattern);
    const matches: string[] = [];
    let truncated = false;

    for await (const file of context.workspace.walkFiles()) {
      if (!matcher.test(file.path)) {
        continue;
      }

      matches.push(file.path);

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

function parseGlobInput(input: GlobInput): GlobInput {
  if (typeof input.pattern !== "string" || input.pattern.trim() === "") {
    throw new LoopForgeError("glob requires a non-empty string pattern.");
  }

  return {
    pattern: input.pattern,
  };
}

function validateGlobPattern(pattern: string): void {
  if (/[?\[\]{}]/u.test(pattern)) {
    throw new LoopForgeError("glob only supports * and ** patterns in v0.3.");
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

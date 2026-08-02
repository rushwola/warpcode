import { AgentLoomError } from "../utils/errors.js";
import { compileGlobPattern } from "./glob.js";
import { MAX_GREP_MATCHES } from "./limits.js";
import type { JsonSchema, ToolDefinition, ToolResult } from "./types.js";

export type GrepInput = {
  pattern: string;
  path?: string;
  include?: string;
};

export const grepInputSchema: JsonSchema = {
  type: "object",
  properties: {
    pattern: {
      type: "string",
      description: "JavaScript regular expression to search for in text files.",
    },
    path: {
      type: "string",
      description: "Directory or file path to search, relative to the workspace root. Defaults to the workspace root.",
    },
    include: {
      type: "string",
      description: "Optional file glob filter, such as *.ts or src/**/*.ts.",
    },
  },
  required: ["pattern"],
  additionalProperties: false,
};

/**
 * 在 workspace 内按行搜索文本。
 *
 * grep 是 dedicated tool，而不是 shell 命令包装。这样 harness 能统一控制 workspace 边界、
 * 忽略目录、输出数量和错误格式，也不会依赖用户机器上是否安装了 rg/grep。
 */
export const grepTool: ToolDefinition<GrepInput> = {
  name: "grep",
  description: "Search text files in the workspace using a JavaScript regular expression.",
  inputSchema: grepInputSchema,
  isReadOnly: true,
  isConcurrencySafe: true,

  /**
   * 执行一次 grep 工具调用。
   *
   * 这个方法只负责 grep 的工具语义：解析输入、编译搜索正则、遍历候选文件、逐行匹配并
   * 组装 ToolResult。路径安全、默认忽略目录和懒遍历由 Workspace 负责，工具层不直接访问 fs。
   */
  async run(input, context): Promise<ToolResult> {
    /**
     * 先把模型输入归一化成内部可用参数。
     *
     * pattern 是必填；path 默认 workspace root；include 是可选的文件 glob 过滤器。
     */
    const parsed = parseGrepInput(input);

    /**
     * grep 的搜索表达式使用 JavaScript RegExp。
     *
     * 如果模型传入非法正则，compileSearchPattern 会抛出 AgentLoomError，随后 ToolExecutor
     * 会把它转换成 error tool_result 回灌给模型，而不是让进程崩溃。
     */
    const pattern = compileSearchPattern(parsed.pattern);

    /**
     * include 只用于缩小文件范围，例如只搜索 TypeScript 源文件。
     *
     * 这里复用 glob 工具的最小 glob 编译逻辑，保证 grep.include 和 glob 工具理解的模式一致。
     */
    const includeMatcher = parsed.include ? compileGlobPattern(parsed.include) : undefined;

    /**
     * matches 是最终要给模型看的行级结果；后面几个计数进入 metadata，帮助调试工具行为。
     */
    const matches: string[] = [];

    /** 实际完成读取并参与逐行匹配的文件数量。 */
    let filesScanned = 0;

    /** 因为文件过大、疑似二进制、读取失败等原因被跳过的文件数量。 */
    let filesSkipped = 0;

    /** 是否因为达到 MAX_GREP_MATCHES 上限而提前停止搜索。 */
    let truncated = false;

    /**
     * walkFiles 是 async generator，所以这里用 for await 按需消费文件。
     *
     * 这样 grep 不需要先拿到整个文件列表；一旦匹配数量达到 MAX_GREP_MATCHES，就可以 break，
     * 后续目录不会继续扫描。
     */
    for await (const file of context.workspace.walkFiles(parsed.path)) {
      /** include 不匹配的文件直接跳过，避免不必要的 readFileWithMeta。 */
      if (includeMatcher && !includeMatcher.test(file.path)) {
        continue;
      }

      try {
        /**
         * 文件读取仍然通过 Workspace 完成。
         *
         * readFileWithMeta 会应用 read_file 同一套大小边界；grep 对被截断的文件选择跳过，
         * 避免在不完整内容上返回容易误导模型的匹配结果。
         */
        const readResult = await context.workspace.readFileWithMeta(file.path);

        /**
         * 这里刻意跳过被截断的大文件，而不是在截断内容上继续 grep。
         *
         * readFileWithMeta 对大文件只返回前 MAX_FILE_BYTES 范围内的内容。如果继续搜索这段
         * 前缀，会产生“看起来完成了全文搜索，实际上只搜索了文件开头”的误导：搜到的结果
         * 可能不完整，没搜到时也可能是假阴性。因此 v0.3 采用更保守的语义：跳过截断文件，
         * 并通过 filesSkipped 记录这个事实。后续可以把 grep 升级为流式逐行扫描大文件。
         *
         * 疑似二进制文件同样跳过，避免把不可读字节流当作普通文本行返回给模型。
         */
        if (readResult.truncated || isLikelyBinary(readResult.content)) {
          filesSkipped += 1;
          continue;
        }

        filesScanned += 1;
        const lines = readResult.content.split(/\r?\n/u);

        for (let index = 0; index < lines.length; index++) {
          /**
           * 每行匹配前重置 lastIndex，避免未来给正则增加 g/y flag 后出现跨行状态污染。
           */
          pattern.lastIndex = 0;

          if (!pattern.test(lines[index])) {
            continue;
          }

          /**
           * grep 输出采用 `path:line:text` 的传统紧凑格式，既省 token，也方便模型引用位置。
           */
          matches.push(`${file.path}:${index + 1}:${lines[index]}`);

          if (matches.length >= MAX_GREP_MATCHES) {
            truncated = true;
            break;
          }
        }
      } catch {
        /**
         * 单个文件不可读不应让整个 grep 失败。
         *
         * 例如权限、文件被删除、编码问题都可能发生；这里记录 skipped，让模型仍能拿到其他
         * 文件的搜索结果。
         */
        filesSkipped += 1;
      }

      if (truncated) {
        break;
      }
    }

    if (truncated) {
      matches.unshift(`Result truncated: showing first ${MAX_GREP_MATCHES} matches.`);
    }

    /**
     * filesSkipped 不能只放在 metadata 里，因为模型主要读取的是 content。
     *
     * 当有文件因为过大、疑似二进制或读取失败被跳过时，正文里也要说明，避免模型把
     * “No matches found.” 误解为整个搜索范围都被完整覆盖。
     */
    const skippedSummary = filesSkipped > 0
      ? `Skipped ${filesSkipped} files because they were too large, binary, or unreadable.`
      : undefined;
    const contentLines = matches.length > 0 ? [...matches] : ["No matches found."];

    if (skippedSummary) {
      contentLines.push(skippedSummary);
    }

    return {
      content: contentLines.join("\n"),
      /**
       * metadata 记录搜索范围、过滤器、匹配数量和是否截断，供 session log、调试和后续
       * context manager 使用；模型真正可见的摘要仍然在 content 中。
       */
      metadata: {
        pattern: parsed.pattern,
        path: parsed.path,
        include: parsed.include,
        matchCount: truncated ? MAX_GREP_MATCHES : matches.length,
        filesScanned,
        filesSkipped,
        truncated,
      },
    };
  },
};

/**
 * 校验并归一化 grep 的模型输入。
 *
 * ToolExecutor 只保证 input 是普通对象，具体字段是否存在、类型是否正确、默认值如何填充，
 * 仍然由工具自己负责。这个函数把“不可信的模型参数”转换成 grep.run 内部可以安全使用的
 * 参数形态。
 */
function parseGrepInput(input: GrepInput): Required<Pick<GrepInput, "pattern" | "path">> & Pick<GrepInput, "include"> {
  /** pattern 是 grep 的核心参数，必须是非空字符串，否则没有可执行的搜索语义。 */
  if (typeof input.pattern !== "string" || input.pattern.trim() === "") {
    throw new AgentLoomError("grep requires a non-empty string pattern.");
  }

  /** path 可选；如果提供，就必须是非空字符串，避免把空路径当成隐式 root 造成歧义。 */
  if (input.path !== undefined && (typeof input.path !== "string" || input.path.trim() === "")) {
    throw new AgentLoomError("grep path must be a non-empty string when provided.");
  }

  /** include 可选；如果提供，就必须是非空字符串，后续会按最小 glob 语法编译。 */
  if (input.include !== undefined && (typeof input.include !== "string" || input.include.trim() === "")) {
    throw new AgentLoomError("grep include must be a non-empty string when provided.");
  }

  return {
    pattern: input.pattern,
    /** 未指定 path 时默认搜索整个 workspace root。 */
    path: input.path ?? ".",
    include: input.include,
  };
}

function compileSearchPattern(pattern: string): RegExp {
  try {
    return new RegExp(pattern, "u");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AgentLoomError(`Invalid grep pattern: ${message}`);
  }
}

function isLikelyBinary(content: string): boolean {
  return content.includes("\0");
}

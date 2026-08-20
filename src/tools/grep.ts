import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { WarpcodeError } from "../utils/errors.js";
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
     * 如果模型传入非法正则，compileSearchPattern 会抛出 WarpcodeError，随后 ToolExecutor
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
        const readResult = await context.workspace.readFileWithMeta(file.path);

        // 疑似二进制文件直接跳过，避免把不可读字节流当作普通文本行返回给模型。
        // readFileWithMeta 对大文件返回前 MAX_FILE_BYTES（200KB）前缀，远大于二进制探测
        // 所需的前几 KB，因此前缀就足以判定二进制。
        if (isLikelyBinary(readResult.content)) {
          filesSkipped += 1;
          continue;
        }

        /**
         * 大文件（超过 MAX_FILE_BYTES）走流式逐行扫描，而不是只扫前缀或整文件读入内存。
         *
         * v1.2.0 之前这里直接跳过截断文件，会产生假阴性：匹配项若在 200KB 之后，grep
         * 会报告 “No matches”。修复方式是用 fs.createReadStream + readline 从头到尾
         * 流式扫描整个文件（文件系统边界已由 walkFiles/resolvePath 保证，file.absolutePath
         * 在 root 内）。小文件仍走同步 split 路径，避免为常见文件付出流的开销。
         */
        if (readResult.truncated) {
          filesScanned += 1;
          const reachedLimit = await streamScanLargeFile({
            absolutePath: file.absolutePath,
            displayPath: file.path,
            pattern,
            matches,
            signal: context.signal,
          });
          if (reachedLimit) {
            truncated = true;
          }
        } else {
          filesScanned += 1;
          const lines = readResult.content.split(/\r?\n/u);

          for (let index = 0; index < lines.length; index++) {
            // 每行匹配前重置 lastIndex，避免未来给正则增加 g/y flag 后出现跨行状态污染。
            pattern.lastIndex = 0;

            if (!pattern.test(lines[index])) {
              continue;
            }

            // grep 输出采用 `path:line:text` 的传统紧凑格式，既省 token，也方便模型引用位置。
            matches.push(`${file.path}:${index + 1}:${clipMatchLine(lines[index], pattern)}`);

            if (matches.length >= MAX_GREP_MATCHES) {
              truncated = true;
              break;
            }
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
      ? `Skipped ${filesSkipped} files because they were binary or unreadable.`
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
    throw new WarpcodeError("grep requires a non-empty string pattern.");
  }

  /** path 可选；如果提供，就必须是非空字符串，避免把空路径当成隐式 root 造成歧义。 */
  if (input.path !== undefined && (typeof input.path !== "string" || input.path.trim() === "")) {
    throw new WarpcodeError("grep path must be a non-empty string when provided.");
  }

  /** include 可选；如果提供，就必须是非空字符串，后续会按最小 glob 语法编译。 */
  if (input.include !== undefined && (typeof input.include !== "string" || input.include.trim() === "")) {
    throw new WarpcodeError("grep include must be a non-empty string when provided.");
  }

  return {
    pattern: input.pattern,
    /** 未指定 path 时默认搜索整个 workspace root。 */
    path: input.path ?? ".",
    include: input.include,
  };
}

/** 匹配行窗口截断后的最大长度（字符）。 */
const MAX_MATCH_LINE_CHARS = 240;
/** 匹配位置前保留的上下文宽度（字符）。 */
const MATCH_CONTEXT_CHARS = 100;

/**
 * 匹配行的窗口截断。
 *
 * 流式扫描修复后，超长单行文件（压缩/生成文件、单行 JSON 等）的整行会被塞进结果——
 * 300KB 单行的匹配会让工具结果膨胀几十万字符。这里把匹配行截到 240 字符以内，并
 * **围绕第一个匹配位置**截取（而非行首）：只留行首的话，匹配在文件深处的行会完全
 * 丢失上下文，模型拿到一行没有标记的文本等于白截。
 *
 * 注意：exec 与调用方的 test 共用 lastIndex（正则可能带 g/y flag），本函数在 exec 前
 * 重置 lastIndex=0，调用方在下一次 test 前也会重置，无跨行状态污染。
 */
function clipMatchLine(line: string, pattern: RegExp): string {
  if (line.length <= MAX_MATCH_LINE_CHARS) return line;
  pattern.lastIndex = 0;
  const m = pattern.exec(line);
  const start = m && m.index > MATCH_CONTEXT_CHARS ? m.index - MATCH_CONTEXT_CHARS : 0;
  const clip = line.slice(start, start + MAX_MATCH_LINE_CHARS);
  const head = start > 0 ? "…" : "";
  const tail = line.length > start + MAX_MATCH_LINE_CHARS ? "…" : "";
  return `${head}${clip}${tail}`;
}

function compileSearchPattern(pattern: string): RegExp {
  try {
    return new RegExp(pattern, "u");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new WarpcodeError(`Invalid grep pattern: ${message}`);
  }
}

function isLikelyBinary(content: string): boolean {
  return content.includes("\0");
}

/**
 * 流式逐行扫描一个大文件（超过 readFileWithMeta 的 MAX_FILE_BYTES 上限）。
 *
 * 为什么需要它：readFileWithMeta 对大文件只返回前 200KB 前缀，grep 若只扫前缀会漏掉
 * 文件后半部分的匹配（假阴性）。这里用 createReadStream + readline 从头到尾按行读取，
 * 全程只保留一行在内存里。路径安全已由 Workspace.walkFiles 保证（absolutePath 在 root 内）。
 *
 * 行为约定：
 * - 命中达 MAX_GREP_MATCHES 立即销毁流并返回 true（告知调用方 truncated）。
 * - signal abort 时销毁流并停止；已收集的命中保留。
 * - 不重复做二进制探测：调用方已用 200KB 前缀确认非二进制，这里直接当文本处理。
 *
 * @returns 是否因为命中上限提前停止。
 */
async function streamScanLargeFile(params: {
  absolutePath: string;
  displayPath: string;
  pattern: RegExp;
  matches: string[];
  signal?: AbortSignal;
}): Promise<boolean> {
  const { absolutePath, displayPath, pattern, matches, signal } = params;

  const stream = createReadStream(absolutePath, { encoding: "utf8", highWaterMark: 64 * 1024 });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });

  let lineNumber = 0;
  let reachedLimit = false;
  let aborted = false;

  const onAbort = () => {
    aborted = true;
    rl.close();
    stream.destroy();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    for await (const line of rl) {
      if (aborted) break;
      lineNumber += 1;

      // 每行匹配前重置 lastIndex，避免正则带 g/y flag 时跨行状态污染。
      pattern.lastIndex = 0;
      if (!pattern.test(line)) {
        continue;
      }

      matches.push(`${displayPath}:${lineNumber}:${clipMatchLine(line, pattern)}`);

      if (matches.length >= MAX_GREP_MATCHES) {
        reachedLimit = true;
        break;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    // 无论正常结束、命中上限还是 abort，都确保底层文件句柄被释放。
    if (!stream.destroyed) {
      rl.close();
      stream.destroy();
    }
  }

  return reachedLimit;
}

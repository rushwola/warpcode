/**
 * grep 工具（v1.2.1 PR 1 重构）。
 *
 * v1.2.0：纯 JS 流式实现，常量 MAX_FILE_BYTES / MAX_GREP_MATCHES + 文件级 truncated 分流。
 *   解决了大文件假阴性，但性能/排序都有限。
 *
 * v1.2.1：把"扫描 + 匹配"逻辑委托给 grepengine.ts 的 GrepEngine 抽象。
 *   优先级链：系统 rg → @vscode/ripgrep → 纯 JS 流式 fallback（全在 grep-engine.ts）。
 *   工具本文件只保留：输入解析、输出格式化、metadata 组装。
 *
 * 仍维护的 v1.2.0 行为契约：
 *   - 输出格式 `<path>:<line>:<text>` 一行一条
 *   - truncate 时前缀 "Result truncated: showing first N matches."
 *   - 无匹配时 "No matches found."
 *   - 跳过二进制/不可读时附加 "Skipped N files because they were binary or unreadable."
 *   - metadata: { pattern, path, include, matchCount, filesScanned, filesSkipped, truncated }
 */
import { WarpcodeError } from "../utils/errors.js";
import { compileGlobPattern } from "./glob.js";
import { MAX_GREP_MATCHES } from "./limits.js";
import {
  clipMatchLine,
  pickGrepEngine,
  type GrepEngine,
} from "./grep-engine.js";
import {
  defaultStatLookup,
  rankMatches,
  type StatLookup,
} from "./grep-ranking.js";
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
 * grep 是 dedicated tool，而不是 shell 命令包装——harness 统一控制 workspace 边界、
 * 忽略目录、输出数量和错误格式。v1.2.1 起引擎选择由 grepengine.ts 决定，工具本文件
 * 不直接接触 ripgrep / spawn / readFile 等 IO 原语。
 */
export const grepTool: ToolDefinition<GrepInput> = {
  name: "grep",
  description: "Search text files in the workspace using a JavaScript regular expression.",
  inputSchema: grepInputSchema,
  isReadOnly: true,
  isConcurrencySafe: true,

  async run(input, context): Promise<ToolResult> {
    const parsed = parseGrepInput(input);

    // 引擎选择：进程内缓存一次，三级优先级链（rg-system → rg-vscode → js-stream）。
    // 缓存可重置（测试环境），但生产环境只 pick 一次。
    const engine = await getOrPickEngine();

    // 仓库默认忽略目录（与 workspace.walkFiles 保持一致）——传给 ripgrep 翻译成
    // --glob 否定形式；stream 引擎暂未消费（走 walkFiles 自然就跳过）。
    const ignoreGlobs = await getDefaultIgnoreGlobs(context);

    const result = await engine.run({
      pattern: parsed.pattern,
      searchRoot: context.workspace.root,
      include: parsed.include,
      ignoreGlobs,
      maxMatches: MAX_GREP_MATCHES,
      signal: context.signal ?? new AbortController().signal,
      stream: () => context.workspace.walkFiles(parsed.path),
      compileGlob: compileGlobPattern,
    });

    /**
     * v1.2.1 PR 2：对引擎返回的 RawMatch[] 排序（mtime × density × type × frecency）。
     * 是把"无序的 200 条"变成"按相关性排的 200 条"，top-N 就是 top rank。
     *
     * v1.2.1 PR 3：frecency 来自 ProjectIndexSearcher——同一份 frecency 在
     * find_file 命中 / read / edit / write / grep 后都同步更新（agent-runtime 的
     * afterToolCall 钩子统一写入）。这里只读不写。
     */
    const stat: StatLookup = defaultStatLookup();
    const ranked = rankMatches(
      result.matches,
      (relPath) => context.projectIndex?.getFrecency(relPath) ?? 0,
      (relPath) => stat(context.workspace.resolvePath(relPath)),
      Date.now(),
    );

    /**
     * 把 RawMatch[] 格式化回 v1.2.0 的 `<path>:<line>:<text>` 紧凑格式。
     * 截断逻辑保持一致：引擎已按 maxMatches 截断，工具层只负责加前缀文本。
     *
     * v1.2.1：行截断统一在工具层做（240 字符窗口）——ripgrep 引擎返回的是完整行，
     * 单行 minified/生成文件会被整行塞进结果，必须在输出前统一裁剪。StreamEngine
     * 已裁过一次（幂等，短行原样返回）。
     */
    const clipPattern = compilePatternSafe(parsed.pattern);
    const lines = ranked.map((m) => formatMatchLine(m, clipPattern));
    if (result.truncated) {
      lines.unshift(
        `Result truncated: showing top ${MAX_GREP_MATCHES} matches ` +
        `(ranked by mtime × density × type × frecency; refine query with include/path to narrow).`,
      );
    }

    /**
     * filesSkipped 的语义文案保持 v1.2.0 形态。"because they were binary or unreadable"
     * 是当时约定的措辞；下面引擎层面包含大文件/不可读等所有跳过原因。
     */
    const skippedSummary = result.filesSkipped > 0
      ? `Skipped ${result.filesSkipped} files because they were binary or unreadable.`
      : undefined;

    const noMatch = !result.truncated && ranked.length === 0;
    const contentLines = noMatch ? ["No matches found."] : lines;
    if (skippedSummary) contentLines.push(skippedSummary);

    return {
      content: contentLines.join("\n"),
      metadata: {
        pattern: parsed.pattern,
        path: parsed.path,
        include: parsed.include,
        matchCount: result.truncated ? MAX_GREP_MATCHES : ranked.length,
        filesScanned: result.filesScanned,
        filesSkipped: result.filesSkipped,
        truncated: result.truncated,
        engine: engine.name,
      },
    };
  },
};

/**
 * 引擎选择缓存：pickGrepEngine 内部 spawnSync 探测 PATH（~50ms），每次 grep 都跑浪费。
 * 缓存结果在进程内有效；测试可调 resetEngineCache 重置。
 */
let cachedEngine: Promise<GrepEngine> | null = null;

function getOrPickEngine(): Promise<GrepEngine> {
  if (!cachedEngine) {
    cachedEngine = pickGrepEngine();
  }
  return cachedEngine;
}

/** 测试 helper：让 pickGrepEngine 下次重新选。 */
export function resetEngineCache(): void {
  cachedEngine = null;
}

/** 测试 helper：强制指定引擎（v1.2.0 流式行为测试用它固定走 StreamEngine）。 */
export function setEngineForTests(engine: GrepEngine): void {
  cachedEngine = Promise.resolve(engine);
}

/**
 * 把 RawMatch 格式化成 `<path>:<line>:<text>`。
 *
 * v1.2.1：行截断在工具层统一做——ripgrep 引擎返回完整行，超长单行（minified/生成
 * 文件）必须在输出前裁剪到 240 字符窗口，否则一条命中就能撑爆上下文。
 */
function formatMatchLine(
  m: { path: string; line: number; text: string },
  clipPattern: RegExp | null,
): string {
  const text = clipPattern ? clipMatchLine(m.text, clipPattern) : m.text;
  return `${m.path}:${m.line}:${text}`;
}

/**
 * 编译行截断用的正则（与引擎内部同形态）。pattern 已在 parseGrepInput 校验非空，
 * 但编译可能因模型传入非法正则在引擎里才抛——这里防御性返回 null（不截断），
 * 让引擎的错误处理路径接管非法正则的报错。
 */
function compilePatternSafe(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, "u");
  } catch {
    return null;
  }
}

/**
 * 和 workspace 默认忽略目录一致的 glob 列表（用 --glob 否定形式）传给 ripgrep。
 *
 * 来源：runtime/build 时不会注入到 tool context，所以这里独立列一份。
 * 保持与 src/workspace/ignore.ts 的 isIgnoredDirectoryName 同步；
 * 若 ignore 列表未来变长，本文件要同步更新。
 */
async function getDefaultIgnoreGlobs(context: { workspace: { root: string } }): Promise<string[]> {
  // 静态列表（与 v1.2.0 walkFiles 走同一规则）。单纯静态——避免对每条 grep 重新读配置。
  // 已知：node_modules, dist, build, .git, out, .next, coverage, target, vendor, __pycache__,
  //       .idea, .vscode, .turbo, .cache
  // 详见 src/workspace/ignore.ts 的 NOISE_DIRS。
  return [
    "node_modules/**",
    "dist/**",
    "build/**",
    ".git/**",
    ".next/**",
    "coverage/**",
    "target/**",
    "out/**",
    "vendor/**",
    "__pycache__/**",
    ".idea/**",
    ".vscode/**",
    ".turbo/**",
    ".cache/**",
  ];
  // suppress unused param warning
  void context;
}

/**
 * 校验并归一化 grep 的模型输入。
 */
function parseGrepInput(input: GrepInput): Required<Pick<GrepInput, "pattern" | "path">> & Pick<GrepInput, "include"> {
  if (typeof input.pattern !== "string" || input.pattern.trim() === "") {
    throw new WarpcodeError("grep requires a non-empty string pattern.");
  }
  if (input.path !== undefined && (typeof input.path !== "string" || input.path.trim() === "")) {
    throw new WarpcodeError("grep path must be a non-empty string when provided.");
  }
  if (input.include !== undefined && (typeof input.include !== "string" || input.include.trim() === "")) {
    throw new WarpcodeError("grep include must be a non-empty string when provided.");
  }

  return {
    pattern: input.pattern,
    path: input.path ?? ".",
    include: input.include,
  };
}

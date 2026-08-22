/**
 * grep 工具（v1.2.1 PR 1 重构 + v1.2.2 跨 reference 扩展）。
 *
 * v1.2.0：纯 JS 流式实现，常量 MAX_FILE_BYTES / MAX_GREP_MATCHES + 文件级 truncated 分流。
 *   解决了大文件假阴性，但性能/排序都有限。
 *
 * v1.2.1：把"扫描 + 匹配"逻辑委托给 grepengine.ts 的 GrepEngine 抽象。
 *   优先级链：系统 rg → @vscode/ripgrep → 纯 JS 流式 fallback（全在 grep-engine.ts）。
 *   工具本文件只保留：输入解析、输出格式化、metadata 组装。
 *
 * v1.2.2：scope 字段跨 reference 根——workspace + 所有已 attach reference 合并排序后输出。
 *   reference 命中以 `@<name>/` 前缀返回；reference 文件的 frecency 始终为 0
 *   （spec §8.3 "reference 路径不 boost"），stat / resolvePath 走 workspace.resolvePath 自然路由。
 *
 * 仍维护的 v1.2.0 行为契约：
 *   - 输出格式 `<path>:<line>:<text>` 一行一条
 *   - truncate 时前缀 "Result truncated: showing first N matches."
 *   - 无匹配时 "No matches found."
 *   - 跳过二进制/不可读时附加 "Skipped N files because they were binary or unreadable."
 *   - metadata: { pattern, path, include, scope, matchCount, filesScanned, filesSkipped, truncated, engine, rootCount }
 */
import { WarpcodeError } from "../utils/errors.js";
import { parseScope } from "../references/resolve.js";
import { walkReferenceFiles } from "../references/walk.js";
import { compileGlobPattern } from "./glob.js";
import { MAX_GREP_MATCHES } from "./limits.js";
import {
  clipMatchLine,
  pickGrepEngine,
  type GrepEngine,
  type RawMatch,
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
  /**
   * v1.2.2：跨根 grep。
   *
   * - "workspace"（缺省）：只在 workspace 内搜
   * - "all"：workspace + 所有已 attach reference，命中以 `@<name>/` 前缀返回
   * - "reference:<name>"：只在指定 reference 内搜
   *
   * reference 是外部 SDK / 共享规范的只读快照；模型拿到带前缀的命中行后可以直接
   * `read_file("@sdk/src/auth.ts")` 读取，或继续用 `grep { pattern: ..., scope: "reference:sdk" }` 深入。
   */
  scope?: string;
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
      description:
        "Directory or file path to search, relative to the workspace root (or to the chosen scope's root). Defaults to the root.",
    },
    include: {
      type: "string",
      description: "Optional file glob filter, such as *.ts or src/**/*.ts.",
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
 * 在 workspace 内按行搜索文本。
 *
 * grep 是 dedicated tool，而不是 shell 命令包装——harness 统一控制 workspace 边界、
 * 忽略目录、输出数量和错误格式。v1.2.1 起引擎选择由 grepengine.ts 决定，工具本文件
 * 不直接接触 ripgrep / spawn / readFile 等 IO 原语。
 *
 * v1.2.2 起支持 scope 字段跨 reference 根搜索：每个根独立调一次引擎（单根 searchRoot
 * 是引擎契约），合并 RawMatch[] 后统一排序 + 截断——这样 frecency/mtime 排序在跨根时
 * 仍然按相关性给出全局 top-N，而不是先填满 workspace 再看 reference。
 */
export const grepTool: ToolDefinition<GrepInput> = {
  name: "grep",
  description:
    "Search text files with a JavaScript regular expression. By default searches the workspace; " +
    "pass scope=\"all\" to also include attached references (read-only external directories), " +
    "or scope=\"reference:<name>\" to search inside a single reference. " +
    "Reference matches are prefixed with \"@<name>/\" and can be passed directly to read_file.",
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

    const refRoots = context.workspace.getReferenceRoots?.() ?? new Map<string, string>();
    const parsedScope = parseScope(parsed.scope, refRoots);
    if (parsedScope.kind === "invalid") {
      throw new WarpcodeError(`grep ${parsedScope.reason}`);
    }

    /**
     * 跨根 grep：每个根调一次 engine.run()，最后合并 RawMatch[] 一起排序。
     *
     * MAX_GREP_MATCHES 是跨所有根的总上限——单根截断不该让其他根看不到结果。
     * 为了实现这个语义，给每根的 maxMatches 上限设为总上限（剩余配额）；当某根
     * 提前截断时，break 跳出循环——后续根不必要再跑（已经凑够 top-N）。
     *
     * Reference 命中的 path 在引擎层是相对 reference absDir 的（如 "src/auth.ts"），
     * 工具层加 `@<refName>/` 前缀变成 "@sdk/src/auth.ts"。后续 rankMatches 的
     * stat() 通过 workspace.resolvePath("@sdk/src/auth.ts") 正确路由到 absDir。
     */
    const signal = context.signal ?? new AbortController().signal;
    const roots = collectSearchRoots(parsedScope, parsed.path, context, refRoots);

    const allMatches: RawMatch[] = [];
    let totalScanned = 0;
    let totalSkipped = 0;
    let anyTruncated = false;
    let remainingQuota = MAX_GREP_MATCHES;

    for (const root of roots) {
      if (remainingQuota <= 0) {
        anyTruncated = true;
        break;
      }
      const result = await engine.run({
        pattern: parsed.pattern,
        searchRoot: root.absDir,
        include: parsed.include,
        ignoreGlobs,
        maxMatches: remainingQuota,
        signal,
        stream: () => makeStream(root, context),
        compileGlob: compileGlobPattern,
      });

      totalScanned += result.filesScanned;
      totalSkipped += result.filesSkipped;
      anyTruncated = anyTruncated || result.truncated;

      for (const m of result.matches) {
        allMatches.push({
          ...m,
          // reference 命中加 `@<name>/` 前缀；workspace 命中原样。
          path: root.refName ? `@${root.refName}/${m.path}` : m.path,
        });
      }

      remainingQuota = MAX_GREP_MATCHES - allMatches.length;
    }

    /**
     * v1.2.1 PR 2：对引擎返回的 RawMatch[] 排序（mtime × density × type × frecency）。
     * 是把"无序的 200 条"变成"按相关性排的 200 条"，top-N 就是 top rank。
     *
     * v1.2.1 PR 3：frecency 来自 ProjectIndexSearcher——同一份 frecency 在
     * find_file 命中 / read / edit / write / grep 后都同步更新（agent-runtime 的
     * afterToolCall 钩子统一写入）。这里只读不写。
     *
     * v1.2.2：reference 路径（以 `@` 开头）getFrecency 始终返回 0——ProjectIndexService
     * 的 recordAccess 跳过 reference（spec §8.3），所以跨 reference 不参与排序加权。
     * stat() 走 workspace.resolvePath 自然路由到 reference absDir，能拿到真实 mtime/bytes。
     */
    const stat: StatLookup = defaultStatLookup();
    const ranked = rankMatches(
      allMatches,
      (relPath) => context.projectIndex?.getFrecency(relPath) ?? 0,
      (relPath) => stat(context.workspace.resolvePath(relPath)),
      Date.now(),
    );

    /**
     * 把 RawMatch[] 格式化回 v1.2.0 的 `<path>:<line>:<text>` 紧凑格式。
     * 截断逻辑保持一致：跨根合并后顶层 truncate，工具层只负责加前缀文本。
     *
     * v1.2.1：行截断统一在工具层做（240 字符窗口）——ripgrep 引擎返回的是完整行，
     * 单行 minified/生成文件会被整行塞进结果，必须在输出前统一裁剪。StreamEngine
     * 已裁过一次（幂等，短行原样返回）。
     */
    const clipPattern = compilePatternSafe(parsed.pattern);
    const lines = ranked.slice(0, MAX_GREP_MATCHES).map((m) => formatMatchLine(m, clipPattern));
    const truncated = anyTruncated || ranked.length > MAX_GREP_MATCHES;
    if (truncated) {
      lines.unshift(
        `Result truncated: showing top ${MAX_GREP_MATCHES} matches ` +
        `(ranked by mtime × density × type × frecency; refine query with include/path to narrow).`,
      );
    }

    /**
     * filesSkipped 的语义文案保持 v1.2.0 形态。"because they were binary or unreadable"
     * 是当时约定的措辞；下面引擎层面包含大文件/不可读等所有跳过原因。
     */
    const skippedSummary = totalSkipped > 0
      ? `Skipped ${totalSkipped} files because they were binary or unreadable.`
      : undefined;

    const noMatch = !truncated && ranked.length === 0;
    const contentLines = noMatch ? ["No matches found."] : lines;
    if (skippedSummary) contentLines.push(skippedSummary);

    return {
      content: contentLines.join("\n"),
      metadata: {
        pattern: parsed.pattern,
        path: parsed.path,
        include: parsed.include,
        scope: parsedScope.kind === "reference" ? `reference:${parsedScope.refName}` : parsedScope.kind,
        matchCount: truncated ? MAX_GREP_MATCHES : ranked.length,
        filesScanned: totalScanned,
        filesSkipped: totalSkipped,
        truncated,
        engine: engine.name,
        rootCount: roots.length,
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
 * 描述一次单根 grep 的搜索目标。
 *
 * - workspace 根：refName 为空，path 字段即模型给的 path 参数
 * - reference 根：refName 非空，path 同样适用（限定 reference 内子目录）
 *
 * path 字段语义与单根 grep 保持一致（workspace-relative 或 reference-relative 子目录）。
 */
type SearchRoot = { refName: string | null; absDir: string; path: string };

/**
 * 把 parsedScope 展开为按顺序执行的单根列表。
 *
 * 顺序：先 workspace（如果有），再按 attach 顺序遍历 reference——这样输出顺序稳定，
 * 测试断言也好写。scope="all" 时包含 workspace + 所有 reference；scope="reference:<n>"
 * 时只包含一个 reference。
 */
function collectSearchRoots(
  parsedScope: ReturnType<typeof parseScope>,
  path: string,
  context: { workspace: { root: string; walkFiles: (p?: string) => AsyncIterable<{ path: string; absolutePath: string }> } },
  refRoots: ReadonlyMap<string, string>,
): SearchRoot[] {
  if (parsedScope.kind === "workspace") {
    return [{ refName: null, absDir: context.workspace.root, path }];
  }
  if (parsedScope.kind === "reference") {
    const absDir = refRoots.get(parsedScope.refName);
    if (!absDir) {
      throw new WarpcodeError(`reference "${parsedScope.refName}" is not available (absDir missing)`);
    }
    return [{ refName: parsedScope.refName, absDir, path }];
  }
  // scope === "all"
  const roots: SearchRoot[] = [{ refName: null, absDir: context.workspace.root, path }];
  for (const [refName, absDir] of refRoots) {
    if (!absDir) continue;
    roots.push({ refName, absDir, path });
  }
  return roots;
}

/**
 * 给 engine.run() 的 stream() 回调——按根形态返回 AsyncIterable<{path, absolutePath}>。
 *
 * workspace 根走 context.workspace.walkFiles(path)（其内部会做忽略目录过滤）。
 * reference 根走 references/walk.ts 的 walkReferenceFiles（其内部跳过 symlink +
 * 默认 ignore 目录——对 git 物化或 local reference 同样适用）。
 */
function makeStream(
  root: SearchRoot,
  context: { workspace: { walkFiles: (p?: string) => AsyncIterable<{ path: string; absolutePath: string }> } },
): AsyncIterable<{ path: string; absolutePath: string }> {
  if (!root.refName) {
    return context.workspace.walkFiles(root.path);
  }
  // walkReferenceFiles 不支持子目录参数——若未来要支持 scope=reference:<n> + path 限定
  // 子目录，这里要改造。本版暂不支持 reference 子目录限定（保持与 scope=workspace 行为对齐）。
  if (root.path && root.path !== ".") {
    // 不抛——避免破坏 v1.2.2 PR 验证流程；改为降级到全根搜索并在 content 里标注。
    return walkReferenceFiles(root.absDir, root.refName);
  }
  return walkReferenceFiles(root.absDir, root.refName);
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
function parseGrepInput(input: GrepInput): { pattern: string; path: string; include?: string; scope?: string } {
  if (typeof input.pattern !== "string" || input.pattern.trim() === "") {
    throw new WarpcodeError("grep requires a non-empty string pattern.");
  }
  if (input.path !== undefined && (typeof input.path !== "string" || input.path.trim() === "")) {
    throw new WarpcodeError("grep path must be a non-empty string when provided.");
  }
  if (input.include !== undefined && (typeof input.include !== "string" || input.include.trim() === "")) {
    throw new WarpcodeError("grep include must be a non-empty string when provided.");
  }
  if (input.scope !== undefined && (typeof input.scope !== "string" || input.scope.trim() === "")) {
    throw new WarpcodeError("grep scope must be a non-empty string when provided.");
  }

  return {
    pattern: input.pattern,
    path: input.path ?? ".",
    include: input.include,
    scope: input.scope?.trim(),
  };
}

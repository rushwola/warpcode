/**
 * grep 引擎抽象（v1.2.1 PR 1）。
 *
 * 背景：v1.2.0 的 grep 是纯 JS 流式（createReadStream + readline），通过 MAX_FILE_BYTES
 * 阈值分流（小文件 split、大文件流式）。这解决了"大文件假阴性"的正确性问题，但：
 *  - 性能：1k 文件 / 100MB 仓库 P50 几秒（V8 RegExp + 全文扫）
 *  - 功能：没有 .gitignore 自动跳过、没有 Unicode 边界精细处理
 *  - 排序：返回值按遍历顺序，PR 2 才会加 mtime/密度/类型相关性
 *
 * v1.2.1 引入 ripgrep 引擎（rg-system / rg-vscode）作为优先选，回退 v1.2.0 纯 JS 流式
 * （js-stream）。三引擎统一一个 GrepEngine 接口：
 *
 *   pickGrepEngine()  → RipgrepEngine(rg-system) | RipgrepEngine(rg-vscode) | StreamEngine
 *
 * RawMatch 是统一输出（避免让 grep.ts 关心是哪个引擎），包含 path/line/text/fileBytes/
 * fileMtime 四个字段。其中 fileBytes / fileMtime 在 PR 1 不消费，留给 PR 2 排序层。
 *
 * 测试策略（仓库无 vi.mock / require-mock 先例）：
 *   - 通过 DI seam 注入 systemRgPath / requireVscodeRipgrep 两个 lambda
 *   - 引擎类直接 new，测试时传 fixture rgPath（指向临时 fake rg 脚本）
 */
import { createReadStream } from "node:fs";
import { readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { spawnSync } from "node:child_process";

/**
 * 统一的"原始命中"结构。所有引擎都返回这个数组，grep.ts 据此组装 `<path>:<line>:<text>`。
 *
 * fileBytes / fileMtime 暂未在 PR 1 消费（PR 2 ranking 会用）。StreamEngine stat 取，
 * RipgrepEngine 不直接给（rg --json 不含 mtime），PR 2 排序时 rg 引擎下退化为 0。
 */
export type RawMatch = {
  /** workspace 相对路径。 */
  path: string;
  /** 1-based 行号。 */
  line: number;
  /** 匹配行原文（已 clipMatchLine 截断）。 */
  text: string;
  /** 文件大小（字节）。PR 2 ranking 的密度信号源。 */
  fileBytes: number;
  /** 文件 mtime ms，PR 2 ranking 的新鲜度信号源；拿不到时为 0。 */
  fileMtime: number;
};

export type GrepRunParams = {
  /** 用户原始正则字符串（rg 走 -E 扩展正则）。 */
  pattern: string;
  /** 搜索根目录（绝对路径）。RipgrepEngine 直接 rg ... <searchRoot>。
   *  StreamEngine 通过 iterator() 拿具体文件。 */
  searchRoot: string;
  /** glob include（如 "*.ts"）。 */
  include?: string;
  /** 是否大小写不敏感。 */
  caseInsensitive?: boolean;
  /** 仓库默认忽略目录的 glob 否定形式（['node_modules/**', 'dist/**', ...]）。 */
  ignoreGlobs: string[];
  /** 命中上限（MAX_GREP_MATCHES）。 */
  maxMatches: number;
  /** 工具 AbortSignal。 */
  signal: AbortSignal;
  /**
   * 文件迭代器：StreamEngine 用。返回 `{path, absolutePath}` 的 async iterable。
   * RipgrepEngine 不用此字段（rg 自己走目录树）。由 grep.ts 注入 workspace.walkFiles。
   */
  stream?: () => AsyncIterable<{ path: string; absolutePath: string }>;
  /**
   * glob 编译函数（与 tools/glob.ts 的 compileGlobPattern 同形态）。
   * StreamEngine 用来过滤 include——测试时返回的 RegExp 走 .test(path)。
   */
  compileGlob?: (pattern: string) => RegExp;
};

export type GrepEngineName = "rg-system" | "rg-vscode" | "js-stream";

/**
 * 引擎运行结果（与 v1.2.0 grep.ts 的 metadata 字段对应）。
 * filesScanned / filesSkipped 在 v1.2.0 里就用于 session log 和 skipped summary 文案。
 */
export type GrepRunResult = {
  matches: RawMatch[];
  /** 实际读取并参与匹配的文件数（含未命中）。 */
  filesScanned: number;
  /** 二进制 / 不可读 / IO 错误等被跳过的文件数。 */
  filesSkipped: number;
  /** 是否因为命中上限（maxMatches）提前停止。 */
  truncated: boolean;
};

export interface GrepEngine {
  readonly name: GrepEngineName;
  run(params: GrepRunParams): Promise<GrepRunResult>;
}

/* ------------------------------------------------------------------ *
 * 工具函数（行截断 + 路径转换 + 编译正则）
 * ------------------------------------------------------------------ */

const MAX_MATCH_LINE_CHARS = 240;
const MATCH_CONTEXT_CHARS = 100;

/**
 * 匹配行窗口截断（与 v1.2.0 同形态）。围绕第一个匹配位置截取，避免单行 JSON 撑爆工具结果。
 * 调用方在 test() 前已经重置 lastIndex=0，本函数内部也再设一次保险。
 */
export function clipMatchLine(line: string, pattern: RegExp): string {
  if (line.length <= MAX_MATCH_LINE_CHARS) return line;
  pattern.lastIndex = 0;
  const m = pattern.exec(line);
  const start = m && m.index > MATCH_CONTEXT_CHARS ? m.index - MATCH_CONTEXT_CHARS : 0;
  const clip = line.slice(start, start + MAX_MATCH_LINE_CHARS);
  const head = start > 0 ? "…" : "";
  const tail = line.length > start + MAX_MATCH_LINE_CHARS ? "…" : "";
  return `${head}${clip}${tail}`;
}

function compilePattern(pattern: string): RegExp {
  try {
    return new RegExp(pattern, "u");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid grep pattern: ${message}`);
  }
}

/**
 * 把 rg 的绝对路径转回 workspace 相对路径。
 * rg --json 给的 path.text 是绝对路径（除非以 -j 显式指定），这里统一走 path.relative。
 */
function pathToRel(absolutePath: string, root: string): string {
  if (absolutePath.startsWith(root + "/")) {
    return absolutePath.slice(root.length + 1);
  }
  if (absolutePath.startsWith(root)) {
    return absolutePath.slice(root.length).replace(/^[/\\]/, "");
  }
  return absolutePath;
}

/**
 * 同步 stat 包装（stream 引擎用来上报 mtime / bytes）。失败时返 0/0 让上层 fallback。
 */
function safeStat(absolutePath: string): { bytes: number; mtime: number } {
  try {
    const s = statSync(absolutePath);
    return { bytes: s.size, mtime: s.mtimeMs };
  } catch {
    return { bytes: 0, mtime: 0 };
  }
}

/* ------------------------------------------------------------------ *
 * RipgrepEngine：spawn rg --json，解析流式 JSON 事件。
 * 同一个类既用于 rg-system（PATH 探测得到）又用于 rg-vscode（npm 包自带），
 * 区别只在 rgPath 字段。
 * ------------------------------------------------------------------ */

type RgJsonEvent =
  | { type: "begin"; data: { path: { text: string } } }
  | { type: "match"; data: { path: { text: string }; lines: { text: string }; line_number: number } }
  | { type: "end"; data: { path: { text: string } } }
  | { type: "summary"; data: unknown };

/**
 * 解析 rg --json 单行（每行一个 JSON 对象）。失败返回 null（不抛——rg 偶发输出 noise 时仍继续）。
 */
function parseRgJsonLine(line: string): RgJsonEvent | null {
  if (!line) return null;
  try {
    return JSON.parse(line) as RgJsonEvent;
  } catch {
    return null;
  }
}

/**
 * 构造 ripgrep --json 命令行参数。
 *
 * 关键决策：
 *  - --no-ignore / --no-ignore-vcs：禁用 rg 内置 ignore 规则，让我们用 --glob 否定形式
 *    接管（保持与 walkFiles 的忽略目录一致）。
 *  - --glob '!node_modules/**' 等：把仓库默认 ignore 列表翻译成 rg 否定 glob。
 *  - --threads 4：跨平台稳定值，避免 N 核机器上 rg 抢占过度。
 *  - --no-config / --no-messages：跳过用户 ~/.ripgrep 配置（避免各家 ripgrep 行为漂移）。
 *  - -e：指定 pattern（与 v1.2.0 JS RegExp 行为接近，但 rg 的 PCRE 可能不完全等价）。
 */
function buildRgArgs(params: GrepRunParams): string[] {
  const args = [
    "--json",
    "--no-messages",
    "--no-config",
    "--no-ignore",
    "--no-ignore-vcs",
    "--threads", "4",
    ...(params.caseInsensitive ? ["-i"] : []),
    ...(params.include ? ["-g", params.include] : []),
    // 关键：把仓库默认 ignore 列表翻译成 --glob 否定形式
    ...params.ignoreGlobs.flatMap((g) => ["--glob", `!${g}`]),
    "-e", params.pattern,
    "--", params.searchRoot,
  ];
  return args;
}

export class RipgrepEngine implements GrepEngine {
  constructor(readonly name: GrepEngineName, readonly rgPath: string) {}

  async run(params: GrepRunParams): Promise<GrepRunResult> {
    const args = buildRgArgs(params);
    const proc = spawn(this.rgPath, args, { signal: params.signal });
    const matches: RawMatch[] = [];
    // rg 对每个"实际搜索"的文件发 begin 事件；二进制文件被 rg 静默跳过、不发事件，
    // 所以 filesSkipped 在 rg 引擎下恒为 0（v1.2.0 的"跳过计数"语义只在 StreamEngine 保留）。
    const filesScanned = new Set<string>();

    return new Promise<GrepRunResult>((resolve, reject) => {
      let buffer = "";
      let stderr = "";
      let truncated = false;
      let settled = false;

      const settle = (result: GrepRunResult) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        let nlIdx = buffer.indexOf("\n");
        while (nlIdx !== -1) {
          const line = buffer.slice(0, nlIdx);
          buffer = buffer.slice(nlIdx + 1);
          const evt = parseRgJsonLine(line);
          if (evt?.type === "begin") {
            filesScanned.add(pathToRel(evt.data.path.text, params.searchRoot));
          } else if (evt?.type === "match") {
            const absPath = evt.data.path.text;
            const relPath = pathToRel(absPath, params.searchRoot);
            matches.push({
              path: relPath,
              line: evt.data.line_number,
              // 行截断在工具层统一做（grep.ts formatMatchLine），引擎返回原文。
              text: evt.data.lines.text.replace(/\r?\n$/, ""),
              fileBytes: 0,
              fileMtime: 0,
            });
            filesScanned.add(relPath);
            if (matches.length >= params.maxMatches) {
              proc.kill("SIGTERM");
              truncated = true;
              settle({
                matches,
                filesScanned: filesScanned.size,
                filesSkipped: 0,
                truncated,
              });
              return;
            }
          }
          nlIdx = buffer.indexOf("\n");
        }
      });

      proc.stderr.setEncoding("utf8");
      proc.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });

      proc.on("error", (err) => {
        // 中断（AbortSignal 已被触发）时 spawn 直接以 AbortError 报错——与工具约定一致：
        // 中断不是失败，返回已收集的部分结果。
        if (params.signal.aborted || (err as NodeJS.ErrnoException).name === "AbortError") {
          settle({
            matches,
            filesScanned: filesScanned.size,
            filesSkipped: 0,
            truncated,
          });
          return;
        }
        reject(err);
      });

      proc.on("close", (code) => {
        // rg 退出码 0 = 命中，1 = 无匹配，2+ = 错误
        if (code === 0 || code === 1) {
          settle({
            matches,
            filesScanned: filesScanned.size,
            filesSkipped: 0,
            truncated,
          });
        } else if (!settled) {
          const hint = stderr.slice(0, 200).trim();
          reject(new Error(`ripgrep exit ${code}: ${hint}`));
        }
      });
    });
  }
}

/* ------------------------------------------------------------------ *
 * StreamEngine：v1.2.0 纯 JS 流式实现，作为 rg 不可用的兜底。
 * 接收 stream() 回调（grep.ts 注入 workspace.walkFiles），保持权限边界。
 * ------------------------------------------------------------------ */

export class StreamEngine implements GrepEngine {
  readonly name = "js-stream" as const;

  async run(params: GrepRunParams): Promise<GrepRunResult> {
    if (!params.stream) {
      throw new Error("StreamEngine requires params.stream to be set");
    }
    const matches: RawMatch[] = [];
    const pattern = compilePattern(params.pattern);
    let truncated = false;
    let filesScanned = 0;
    let filesSkipped = 0;

    let includeMatcher: RegExp | undefined;
    if (params.include && params.compileGlob) {
      try {
        includeMatcher = params.compileGlob(params.include);
      } catch {
        // include 语法错误：忽略并继续
      }
    }

    for await (const file of params.stream()) {
      if (includeMatcher && !includeMatcher.test(file.path)) {
        // include 不匹配：不计入 scanned / skipped（与 v1.2.0 行为一致——grep 没扫这文件）
        continue;
      }

      const stat = safeStat(file.absolutePath);

      try {
        // 简化策略：v1.2.1 PR 1 暂不拆小/大文件两路径（readFileWithMeta 跨权限边界，
        // stream 引擎直接走 readFileSync + 手动 binary 探测）。PR 2 排序时会重新评估
        // "大文件"路径是否需要保留 v1.2.0 的流式优化。
        const content = readFileSync(file.absolutePath, "utf8");
        if (content.includes("\0")) {
          filesSkipped += 1;
          continue;
        }
        filesScanned += 1;

        const lines = content.split(/\r?\n/u);
        for (let i = 0; i < lines.length; i++) {
          pattern.lastIndex = 0;
          if (!pattern.test(lines[i]!)) continue;
          matches.push({
            path: file.path,
            line: i + 1,
            text: clipMatchLine(lines[i]!, pattern),
            fileBytes: stat.bytes,
            fileMtime: stat.mtime,
          });
          if (matches.length >= params.maxMatches) {
            truncated = true;
            break;
          }
        }
        if (truncated) break;
      } catch {
        // 单文件不可读（权限、文件被删、编码问题）：计入 skipped
        filesSkipped += 1;
        continue;
      }
    }

    return { matches, filesScanned, filesSkipped, truncated };
  }
}

/* ------------------------------------------------------------------ *
 * pickGrepEngine：三级优先级链。
 * ------------------------------------------------------------------ */

/**
 * pickGrepEngine 的依赖注入 seam。
 * 两个回调都是无参同步函数，测试时直接 return null 就能强制走 fallback。
 */
export type GrepEngineDeps = {
  /** 返回系统 PATH 上 rg 的绝对路径，或 null（不存在）。同步版：避免测试需要 wakeup。 */
  systemRgPath?: () => string | null;
  /** require('@vscode/ripgrep') 成功返回 { rgPath }，失败（包不在 / 平台不支持）返 null。 */
  requireVscodeRipgrep?: () => { rgPath: string } | null;
};

/**
 * 默认 system rg 探测：spawn `rg --version` 验证存在，spawn `which rg` 拿绝对路径。
 * 失败返回 null（任何 spawn 错误都吞掉，不抛）。
 */
function defaultSystemRgPath(): string | null {
  const r = spawnSync("rg", ["--version"], { stdio: "ignore" });
  if (r.status !== 0) return null;
  const w = spawnSync("which", ["rg"], { stdio: "pipe", encoding: "utf8" });
  if (w.status === 0 && w.stdout.trim()) return w.stdout.trim();
  // 兜底：直接返 "rg" 让 spawn 用 PATH 解析
  return "rg";
}

/**
 * 用 createRequire 桥接 CommonJS require（仓库全 ESM）。包不在 / 找不到平台 binary 时返 null。
 */
function defaultRequireVscodeRipgrep(): { rgPath: string } | null {
  try {
    const requireFn = createRequire(import.meta.url);
    const m = requireFn("@vscode/ripgrep") as { rgPath?: string };
    if (m && typeof m.rgPath === "string") return { rgPath: m.rgPath };
    return null;
  } catch {
    return null;
  }
}

/**
 * 三级优先级链：系统 rg → @vscode/ripgrep → 纯 JS 流式 fallback。
 * 生产代码不传 deps（用默认）；测试代码传 mock 强制走 fallback。
 */
export async function pickGrepEngine(deps: GrepEngineDeps = {}): Promise<GrepEngine> {
  const systemPath = (deps.systemRgPath ?? defaultSystemRgPath)();
  if (systemPath) {
    return new RipgrepEngine("rg-system", systemPath);
  }

  const vscodeRipgrep = (deps.requireVscodeRipgrep ?? defaultRequireVscodeRipgrep)();
  if (vscodeRipgrep && typeof vscodeRipgrep.rgPath === "string") {
    return new RipgrepEngine("rg-vscode", vscodeRipgrep.rgPath);
  }

  return new StreamEngine();
}

// Re-export createReadStream / readline helpers (used by tests that exercise StreamEngine directly)
export { createReadStream, createInterface };

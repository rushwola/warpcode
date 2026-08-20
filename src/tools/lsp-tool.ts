/**
 * lsp 工具：单个聚合的 LSP 语义查询入口（v1.1）。
 *
 * 设计（spec §9）：不是每个 operation 一个工具，而是一个 `lsp` 工具 + operation 判别字段。
 * 这样工具数量恒定（不会因 24 个 server 膨胀 tools 数组），模型通过 oneOf schema 知道
 * 每种 operation 需要的参数形状。只读、可并发，默认需用户确认（spawn server 会扫描项目）。
 *
 * 输入坐标用 1-based（line/character，与编辑器一致），client 内部转 0-based。
 */
import type { LspController } from "../lsp/controller.js";
import type { LspManager } from "../lsp/manager.js";
import type { LspDocumentSymbol, LspWorkspaceSymbol } from "../lsp/types.js";
import {
  formatCallItems,
  formatDocumentSymbol,
  formatHover,
  formatLocations,
  formatWorkspaceSymbols,
  parseKindFilter,
} from "../lsp/formatter.js";
import type { JsonSchema, ToolDefinition, ToolResult } from "./types.js";

const POSITION_PROPERTIES = {
  filePath: { type: "string", description: "Path to the file, relative to the workspace root." },
  line: { type: "integer", minimum: 1, description: "1-based line number." },
  character: { type: "integer", minimum: 1, description: "1-based column/character offset." },
} as const;

const POSITION_REQUIRED = ["filePath", "line", "character"];

/** oneOf 判别联合：operation 决定参数形状（spec §9.1）。 */
const lspInputSchema: JsonSchema = {
  type: "object",
  oneOf: [
    {
      description: "Get hover information (type, docs) at a position.",
      properties: { operation: { const: "hover" }, ...POSITION_PROPERTIES },
      required: ["operation", ...POSITION_REQUIRED],
      additionalProperties: false,
    },
    {
      description: "Go to definition of the symbol at a position.",
      properties: { operation: { const: "definition" }, ...POSITION_PROPERTIES },
      required: ["operation", ...POSITION_REQUIRED],
      additionalProperties: false,
    },
    {
      description: "Go to the type definition of the symbol at a position (the declaration of its inferred type).",
      properties: { operation: { const: "typeDefinition" }, ...POSITION_PROPERTIES },
      required: ["operation", ...POSITION_REQUIRED],
      additionalProperties: false,
    },
    {
      description: "Find all references to the symbol at a position.",
      properties: { operation: { const: "references" }, ...POSITION_PROPERTIES },
      required: ["operation", ...POSITION_REQUIRED],
      additionalProperties: false,
    },
    {
      description: "Go to the implementation(s) of the symbol at a position.",
      properties: { operation: { const: "implementation" }, ...POSITION_PROPERTIES },
      required: ["operation", ...POSITION_REQUIRED],
      additionalProperties: false,
    },
    {
      description: "List callers (incoming calls) of the function at a position.",
      properties: { operation: { const: "incomingCalls" }, ...POSITION_PROPERTIES },
      required: ["operation", ...POSITION_REQUIRED],
      additionalProperties: false,
    },
    {
      description: "List callees (outgoing calls) of the function at a position.",
      properties: { operation: { const: "outgoingCalls" }, ...POSITION_PROPERTIES },
      required: ["operation", ...POSITION_REQUIRED],
      additionalProperties: false,
    },
    {
      description: "List all symbols (functions, classes, etc.) in a file.",
      properties: {
        operation: { const: "documentSymbol" },
        filePath: POSITION_PROPERTIES.filePath,
      },
      required: ["operation", "filePath"],
      additionalProperties: false,
    },
    {
      description: "Search the whole workspace for a symbol by name.",
      properties: {
        operation: { const: "workspaceSymbol" },
        query: {
          type: "string",
          description:
            "Case-insensitive symbol name to search for. Omit (empty string) to list all symbols, " +
            "useful together with kind to enumerate e.g. all classes.",
        },
        kind: {
          type: "string",
          description: "Filter by LSP SymbolKind category: class, interface, function, method, variable, enum, struct, type.",
          enum: ["class", "interface", "function", "method", "variable", "enum", "struct", "type"],
        },
        filePath: {
          type: "string",
          description: "Only return symbols whose file path contains this substring (workspace-relative).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum number of symbols to return (default 50, hard cap 200).",
        },
      },
      required: ["operation"],
      additionalProperties: false,
    },
  ],
};

export type LspOperation =
  | "hover" | "definition" | "references" | "implementation" | "typeDefinition"
  | "incomingCalls" | "outgoingCalls"
  | "documentSymbol" | "workspaceSymbol";

export type LspToolInput = {
  operation: LspOperation;
  filePath?: string;
  line?: number;
  character?: number;
  query?: string;
  kind?: string;
  limit?: number;
};

export function createLspTool(controller: LspController): ToolDefinition<LspToolInput> {
  return {
    name: "lsp",
    description:
      "Query the local Language Server for code intelligence. " +
      "ALWAYS try this BEFORE grep/read_file for semantic code questions: " +
      "looking up a function/class definition, finding all call sites of a symbol, " +
      "getting the type or docs under the cursor, listing the symbols in a file, " +
      "or searching the whole workspace for a symbol by name. " +
      "Only fall back to grep if the lsp tool returns no results. " +
      "Coordinates (line, character) are 1-based. " +
      "After editing a file, diagnostics are attached to the edit result automatically — " +
      "you do not need a separate lsp operation for that.",
    inputSchema: lspInputSchema,
    isReadOnly: true,
    isConcurrencySafe: true,

    async run(input, context): Promise<ToolResult> {
      // 每次调用惰性取当前 manager：reloadFromConfig 可能已替换底层实例，总开关关闭时为 null。
      const manager = controller.getManager();
      if (!manager) {
        return {
          content: "LSP is currently disabled. Re-enable it in Settings → LSP to use this tool.",
          isError: true,
        };
      }
      const op = input.operation;
      const root = context.workspace.root;

      // workspaceSymbol 不需要文件路径；其余操作都需要。
      if (op !== "workspaceSymbol") {
        if (!input.filePath) {
          return { content: `operation '${op}' requires a filePath.`, isError: true };
        }
        const absPath = context.workspace.resolvePath(input.filePath);

        // 先把文件内容同步给可能启动的 server（didOpen/didChange），保证查询基于最新内容。
        let text: string;
        try {
          text = await context.workspace.readFile(input.filePath);
        } catch {
          return { content: `File not found or unreadable: ${input.filePath}`, isError: true };
        }

        if (!manager.hasServerForFile(absPath)) {
          const hint = collectInstallHints(manager);
          return {
            content:
              `No language server is configured for '${input.filePath}'.` +
              (hint ? ` Install one to enable LSP features:\n${hint}` : ""),
            isError: true,
          };
        }

        await manager.touchFile(absPath, text);
        const signal = context.signal;

        switch (op) {
          case "hover": {
            const hovers = await manager.hover(absPath, toZero(input.line), toZero(input.character), signal);
            return { content: formatHover(hovers), metadata: { operation: "hover", filePath: input.filePath } };
          }
          case "definition": {
            const locs = await manager.definition(absPath, toZero(input.line), toZero(input.character), signal);
            return title(`definition ${input.filePath}:${input.line}:${input.character}`, formatLocations(locs, root));
          }
          case "typeDefinition": {
            const locs = await manager.typeDefinition(absPath, toZero(input.line), toZero(input.character), signal);
            return title(`typeDefinition ${input.filePath}:${input.line}:${input.character}`, formatLocations(locs, root));
          }
          case "references": {
            const locs = await manager.references(absPath, toZero(input.line), toZero(input.character), signal);
            return title(`references ${input.filePath}:${input.line}:${input.character}`, formatLocations(locs, root));
          }
          case "implementation": {
            const locs = await manager.implementation(absPath, toZero(input.line), toZero(input.character), signal);
            return title(`implementation ${input.filePath}:${input.line}:${input.character}`, formatLocations(locs, root));
          }
          case "incomingCalls": {
            const items = await manager.incomingCalls(absPath, toZero(input.line), toZero(input.character), signal);
            return title(`incoming calls ${input.filePath}:${input.line}:${input.character}`, formatCallItems(items, root));
          }
          case "outgoingCalls": {
            const items = await manager.outgoingCalls(absPath, toZero(input.line), toZero(input.character), signal);
            return title(`outgoing calls ${input.filePath}:${input.line}:${input.character}`, formatCallItems(items, root));
          }
          case "documentSymbol": {
            const symbols = await manager.documentSymbol(absPath, signal);
            return { content: formatDocumentSymbol(symbols, root, absPath), metadata: { operation: "documentSymbol", filePath: input.filePath } };
          }
          default:
            return { content: `Unknown lsp operation: ${op as string}`, isError: true };
        }
      }

      // workspaceSymbol（query 可空：空串列全量，配合 kind/filePath 过滤）。
      const query = input.query ?? "";
      const limit = Math.min(200, Math.max(1, input.limit ?? 50));
      const kindCodes = input.kind ? parseKindFilter(input.kind) : undefined;
      if (input.kind && (!kindCodes || kindCodes.size === 0)) {
        return { content: `Unknown kind filter: ${input.kind}`, isError: true };
      }
      let locs = await manager.workspaceSymbol(query, context.signal, limit + 20);

      // 空 query：列全量符号。部分 server（tsserver 等）对 workspace/symbol 的空 query
      // **直接返回空数组**（预热 + 轮询也无效，E2E 实测确认）——所以空 query 退化为
      // "预热打开一批文件 → 逐个 documentSymbol 聚合"（documentSymbol 是已验证可靠的通路）。
      // kind/filePath 过滤与 limit 截断统一在下方"结果后处理"执行（聚合会覆盖 locs，
      // 过滤必须在其后，否则会像 v1.2 早期版本那样被绕过去）。
      if (query.trim() === "") {
        const warmupInfo = await warmupWorkspaceForSymbol(manager, context.workspace, query, context.signal);
        if (warmupInfo.didWarmup && warmupInfo.allFiles.length > 0) {
          manager.log(`[workspaceSymbol] empty query: aggregating documentSymbol over ${warmupInfo.allFiles.length} opened files`);
          locs = await aggregateDocumentSymbols(manager, warmupInfo.allFiles, root, context.signal);
        }
      } else if (locs.length === 0) {
        // 非空 query 空结果预热：LSP workspace/symbol 默认只在已打开的文件里搜（tsserver 等）。
        // 如果一个文件都没打开过，直接搜必然为空——此时自动打开一批同语言文件喂给 server，
        // 再查一次。这弥补了"grep 能搜全工作区、LSP 只能搜已打开文件"的体验差距。
        manager.log(`[workspaceSymbol] first query for "${query}" returned 0 results, starting warmup...`);
        const warmupInfo = await warmupWorkspaceForSymbol(manager, context.workspace, query, context.signal);
        if (warmupInfo.didWarmup) {
          manager.log(
            `[workspaceSymbol] warmup done: ${warmupInfo.filesOpened} files opened, ` +
            `${warmupInfo.serversStarted} servers started, exts=[${[...warmupInfo.extensions].join(",")}]`,
          );
          manager.log(
            `[workspaceSymbol] all warmup files:\n${warmupInfo.allFiles.map((f) => "  " + f).join("\n")}`,
          );
          // 对每个主要语言发一次 documentSymbol，作为"踢醒"触发项目加载。
          //
          // 为什么需要这个：tsserver 等语言服务器是懒加载的——initialize 完成只说明握手
          // 成功，不代表项目图已经建好。didOpen 只是通知"文件在这里"，server 可能
          // 还在等真正的语义请求进来才开始干活。workspace/symbol 请求本身似乎不会触发
          // 项目加载（或者优先级很低），但 documentSymbol / hover 这类单文件请求会。
          //
          // 强类型语言（TS/Python/Go 等）的项目加载最重，优先用它们的文件来 kick。
          // 并发 kick 多个语言，等它们都返回（代表 server 已开始处理语义请求）。
          const kickExts = [".ts", ".tsx", ".py", ".go", ".rs", ".vue", ".svelte", ".astro", ".js", ".jsx"];
          const kickedExts = new Set<string>();
          const kickJobs: Promise<unknown>[] = [];
          for (const file of warmupInfo.allFiles) {
            const ext = kickExts.find((e) => file.endsWith(e));
            if (!ext || kickedExts.has(ext)) continue;
            kickedExts.add(ext);
            const absFile = file.startsWith("/") ? file : `${root}/${file}`;
            manager.log(`[workspaceSymbol] kick: documentSymbol on ${file}`);
            kickJobs.push(manager.documentSymbol(absFile, context.signal).catch(() => undefined));
          }
          // 等所有 kick 完成，确保 server 被真正激活后再轮询。
          await Promise.all(kickJobs);

          // 诊断：检查 TS 文件的 documentSymbol 是否有结果。
          // 如果 TS kick 返回了符号但 workspaceSymbol 搜不到 TS 文件里的，
          // 说明文件已被单文件分析，但 workspace 级索引还没建好。
          const firstTsFile = warmupInfo.allFiles.find((f) => f.endsWith(".ts"));
          if (firstTsFile) {
            const absTs = firstTsFile.startsWith("/") ? firstTsFile : `${root}/${firstTsFile}`;
            const tsSyms = await manager.documentSymbol(absTs, context.signal);
            manager.log(`[workspaceSymbol] diagnostic: TS documentSymbol(${firstTsFile}) = ${tsSyms.length} symbols`);
            if (tsSyms.length > 0) {
              manager.log(`[workspaceSymbol] diagnostic: TS sample symbols: ${tsSyms.slice(0, 5).map((s) => s.name).join(", ")}`);
            }
          }
          // 预热后轮询重试：server 构建项目图的时间不确定（几百 ms 到几秒）。
          // 每 200ms 查一次，最多等 5 秒，有结果立即返回。
          // TS 项目完整索引可能要 3-5 秒（取决于项目大小），第一次调用稍慢但后续是毫秒级。
          const MAX_WAIT_MS = 5000;
          const POLL_INTERVAL_MS = 200;
          const start = Date.now();
          let attempts = 0;
          while (locs.length === 0 && Date.now() - start < MAX_WAIT_MS && !context.signal?.aborted) {
            await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
            attempts++;
            let polled = await manager.workspaceSymbol(query, context.signal, limit + 20);
            if (kindCodes || input.filePath) {
              const needle = input.filePath?.toLowerCase();
              polled = polled.filter((s) => {
                if (kindCodes && !kindCodes.has(s.kind)) return false;
                if (needle && !s.path.toLowerCase().includes(needle)) return false;
                return true;
              });
            }
            locs = polled;
            manager.log(`[workspaceSymbol] poll #${attempts} (${Date.now() - start}ms): ${locs.length} results`);
          }
          if (locs.length > 0) {
            manager.log(`[workspaceSymbol] success after ${attempts} polls (${Date.now() - start}ms): ${locs.length} results`);
          } else {
            manager.log(`[workspaceSymbol] still empty after ${MAX_WAIT_MS}ms polling, giving up`);
            // 诊断：列出所有 server 状态，帮助排查"为什么还是空"。
            const statuses = manager.listStatuses();
            const summary = statuses
              .filter((s) => s.status !== "disabled")
              .map((s) => `${s.id}=${s.status}${s.error ? ` (${s.error.slice(0, 60)})` : ""}`)
              .join(", ");
            manager.log(`[workspaceSymbol] server statuses: ${summary}`);
          }
        } else {
          manager.log(`[workspaceSymbol] warmup skipped: ${warmupInfo.reason}`);
        }
      }

      // 结果后处理：kind/filePath 统一过滤 + limit 截断。
      // 必须在所有 locs 赋值路径（workspaceSymbol 直接返回 / 空 query 聚合 / 预热轮询）
      // 之后执行——早期版本把它放在空 query 聚合之前，聚合结果直接绕过过滤。
      if (kindCodes || input.filePath) {
        const needle = input.filePath?.toLowerCase();
        locs = locs.filter((s) => {
          if (kindCodes && !kindCodes.has(s.kind)) return false;
          if (needle && !s.path.toLowerCase().includes(needle)) return false;
          return true;
        });
      }
      if (locs.length > limit) locs = locs.slice(0, limit);

      const heading = query ? `workspaceSymbol "${query}"` : "workspaceSymbol (all)";
      return title(heading, formatWorkspaceSymbols(locs, root));
    },
  };
}

/**
 * 空 query 列全量的实现：对已打开（预热）的文件逐个 documentSymbol 并递归展平。
 *
 * 为什么不用 workspace/symbol：tsserver 等 server 对空 query 直接返回空数组（E2E 实测），
 * 预热/轮询都无效；而 documentSymbol 是单文件可靠通路。聚合结果与 workspace/symbol 的
 * LspWorkspaceSymbol 形状一致（path/line/character/name/kind），可直接走统一的
 * kind/filePath 过滤与 limit 截断。
 */
async function aggregateDocumentSymbols(
  manager: LspManager,
  relFiles: string[],
  root: string,
  signal?: AbortSignal,
): Promise<LspWorkspaceSymbol[]> {
  const out: LspWorkspaceSymbol[] = [];
  for (const rel of relFiles) {
    const abs = rel.startsWith("/") ? rel : `${root}/${rel}`;
    const tree = await manager.documentSymbol(abs, signal).catch(() => undefined);
    if (!tree) continue;
    flattenSymbols(tree, abs, out);
  }
  return out;
}

/** 递归展平 documentSymbol 树（children 是嵌套的 class 方法等），补上绝对路径与位置。 */
function flattenSymbols(nodes: LspDocumentSymbol[], absPath: string, out: LspWorkspaceSymbol[]): void {
  for (const node of nodes) {
    out.push({
      name: node.name,
      kind: node.kind,
      path: absPath,
      line: node.selectionRange.startLine,
      character: node.selectionRange.startCharacter,
      ...(node.detail ? { containerName: node.detail } : {}),
    });
    flattenSymbols(node.children, absPath, out);
  }
}

/** 给工具结果加一行简短标题（UI 用作卡片头，模型也能看到操作摘要）。 */
function title(head: string, body: string): ToolResult {
  return { content: `${head}\n${body}`, metadata: { title: head } };
}

function toZero(n: number | undefined): number {
  return Math.max(0, (n ?? 1) - 1);
}

function collectInstallHints(manager: LspManager): string {
  return manager
    .listServers()
    .map((s) => (s.installHint ? `- ${s.name ?? s.id}: ${s.installHint}` : undefined))
    .filter((s): s is string => Boolean(s))
    .join("\n");
}

/**
 * workspaceSymbol 空结果时的预热：批量打开一批同语言文件，让 server 有索引可搜。
 *
 * 为什么需要这个：
 *   1. workspace/symbol 是 LSP 里少数不带文件上下文的操作——它不会触发 server 启动，
 *      如果还没有任何 server 在跑，直接返回空（runAll 只遍历已连接 client）。
 *   2. 即使 server 已经启动，tsserver 等也只在已打开的文件里搜 workspace/symbol，
 *      一个文件都没打开过同样返回空。
 *
 * 预热策略：
 *   1. 收集所有已注册（启用中、未失败）server 的扩展名并集；
 *   2. 用 walkFiles 遍历工作区，按扩展名过滤，最多取 40 个文件（上限控制开销）；
 *   3. 逐个读文件 + touchFile（发 didOpen，顺带触发 server 冷启动）；
 *   4. 等 server 消化（500ms，给首次启动的 server 留够构建项目图的时间），然后 retry。
 *
 * 返回结构化信息：didWarmup=true 时带统计数据，false 时带原因。
 */
type WarmupResult =
  | { didWarmup: true; extensions: Set<string>; filesOpened: number; serversStarted: number; allFiles: string[] }
  | { didWarmup: false; reason: string };

async function warmupWorkspaceForSymbol(
  manager: LspManager,
  workspace: { walkFiles(path?: string): AsyncIterable<{ path: string; absolutePath: string }>; readFile(p: string): Promise<string>; root: string },
  _query: string,
  signal?: AbortSignal,
): Promise<WarmupResult> {
  // 收集所有可用于 workspace 搜索的 server 的扩展名。
  // 不只是 "ready" 的——server 可能还没启动（workspaceSymbol 不触发 spawn），
  // 但只要是已启用、没挂的，都应该参与预热（touchFile 会帮它启动）。
  const exts = new Set<string>();
  for (const s of manager.listStatuses()) {
    if (s.status === "error" || s.status === "disabled") continue;
    for (const ext of s.extensions) exts.add(ext.toLowerCase());
  }
  if (exts.size === 0) return { didWarmup: false, reason: "no enabled servers found" };

  manager.log(`[workspaceSymbol] warmup: target exts=[${[...exts].join(",")}]`);
  const beforeReady = manager.listStatuses().filter((s) => s.status === "ready").length;

  // 收集候选文件：按扩展名分组，每组最多 8 个，整体最多 40 个。
  //
  // 为什么要分组：walkFiles 按目录顺序遍历，根目录下的 .json/.yaml 等配置文件会先被
  // 遇到，如果不分组，它们会把所有名额占满，导致真正有符号的源代码文件一个都没
  // 打开——最终 workspaceSymbol 还是空。分组保证每种语言都有代表性文件被加载。
  //
  // 同时排除"几乎不会有 workspace symbol"的纯配置文件扩展名：json/yaml/css 等
  // 的 LSP 就算支持 workspace/symbol，符号也很少，对搜索帮助不大。
  const LOW_VALUE_EXTS = new Set([
    ".json", ".yaml", ".yml", ".css", ".scss", ".less",
    ".sh", ".bash", ".zsh", ".tf", ".dockerfile",
  ]);
  const codeExts = new Set([...exts].filter((e) => !LOW_VALUE_EXTS.has(e)));
  const searchExts = codeExts.size > 0 ? codeExts : exts; // 全是配置文件时再降级

  // 每类扩展名文件数上限：不需要太多，tsserver 等语言服务器会通过 import 链
  // 自动发现项目里的其他文件。打开太多反而有副作用：
  //
  // 1. tsserver 打开测试文件（.test.ts 等被 tsconfig exclude 的文件）时，
  //    会创建 inferred project，导致 workspace/symbol 结果变空（这是 tsserver
  //    的已知行为：多个 project 时 workspace/symbol 可能走了错误的 project）。
  // 2. 打开太多文件会触发 tsserver 的"完整项目构建"，期间 workspace/symbol 不可用。
  //
  // 经验值：每种语言 3 个文件足够触发项目加载，同时避免上述副作用。
  const MAX_TOTAL = 20;
  const MAX_PER_EXT = 3;
  const perExtCount = new Map<string, number>();
  const candidates: Array<{ rel: string; abs: string }> = [];

  /**
   * 判断是否是测试文件。测试文件通常不在主项目的 tsconfig include 中，
   * 打开它们可能触发 tsserver 的 inferred project，导致 workspace/symbol 失效。
   * warmup 阶段跳过，优先保证主项目的符号索引可用。
   */
  function isTestFile(lowerPath: string): boolean {
    const basename = lowerPath.split("/").pop() ?? lowerPath;
    if (basename.includes(".test.") || basename.includes(".spec.")) return true;
    if (lowerPath.includes("/__tests__/") || lowerPath.includes("/__spec__/")) return true;
    if (lowerPath.startsWith("__tests__/") || lowerPath.startsWith("__spec__/")) return true;
    return false;
  }

  try {
    for await (const entry of workspace.walkFiles()) {
      if (signal?.aborted) break;
      const lower = entry.path.toLowerCase();
      // 跳过测试文件，避免破坏 tsserver 的 workspace/symbol
      if (isTestFile(lower)) continue;
      // 找到匹配的扩展名（取最长匹配，避免 .ts 匹配 .d.ts 这种边界问题）
      let matchedExt: string | null = null;
      for (const ext of searchExts) {
        if (lower.endsWith(ext) && (!matchedExt || ext.length > matchedExt.length)) {
          matchedExt = ext;
        }
      }
      if (!matchedExt) continue;
      // 每组上限
      const count = perExtCount.get(matchedExt) ?? 0;
      if (count >= MAX_PER_EXT) continue;
      perExtCount.set(matchedExt, count + 1);
      candidates.push({ rel: entry.path, abs: entry.absolutePath });
      if (candidates.length >= MAX_TOTAL) break;
    }
  } catch (e) {
    return { didWarmup: false, reason: `walkFiles failed: ${String(e)}` };
  }
  if (candidates.length === 0) {
    return { didWarmup: false, reason: `no matching files for search exts [${[...searchExts].join(",")}]` };
  }

  const perExtSummary = [...perExtCount.entries()].map(([e, n]) => `${e}:${n}`).join(", ");
  manager.log(`[workspaceSymbol] warmup: ${candidates.length} candidate files (${perExtSummary}), opening...`);

  // 批量 didOpen：读文件 + touchFile。
  // 并发度设为 8，避免一次性把 server 打满。
  const concurrency = 8;
  let idx = 0;
  let opened = 0;
  async function worker() {
    while (idx < candidates.length && !signal?.aborted) {
      const i = idx++;
      const { rel, abs } = candidates[i];
      try {
        const text = await workspace.readFile(rel);
        await manager.touchFile(abs, text);
        opened++;
      } catch {
        /* 单个文件失败不影响整体预热 */
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const afterReady = manager.listStatuses().filter((s) => s.status === "ready").length;

  // 给 server 一个最短消化时间（200ms）。调用方会轮询重试，所以这里只确保 server
  // 拿到了 didOpen 通知并开始处理；真正的等待由调用方的轮询负责（最多 3s）。
  await new Promise((r) => setTimeout(r, 200));

  return {
    didWarmup: true,
    extensions: exts,
    filesOpened: opened,
    serversStarted: afterReady - beforeReady,
    allFiles: candidates.map((c) => c.rel),
  };
}

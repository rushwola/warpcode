/**
 * LSP 内核领域类型（src/lsp/）。
 *
 * 这一层刻意不依赖 vscode-languageserver-protocol 的重型 client 抽象，只借用
 * vscode-languageserver-types 的数据形状（Diagnostic/Position/Range 等）。所有面向
 * Warpcode 内部（manager、工具、runtime、UI）的类型都在这里定义，避免协议细节外泄。
 *
 * 分层约束：
 *   - 本文件及整个 src/lsp/ 不得 import src/runtime/ 或 src/tools/；
 *   - 入口层只能经 src/runtime/ 的门面访问这里的能力（由 check-boundaries 强制）。
 */
import type { Diagnostic } from "vscode-languageserver-types";

/**
 * LSP server 在 UI / 状态事件中的生命周期状态。
 * "disabled" 表示用户在配置里把该内置 server 设为 enabled:false——它留在列表里供设置页
 * 展示为"未勾选"，但 manager 不会为其路由/spawn（不进 options.servers）。
 */
export type LspServerStatus = "starting" | "ready" | "error" | "disabled";

/**
 * 单个 LSP server 的静态定义（由 catalog 或用户自定义配置产出）。
 *
 * manager 据此做扩展名路由、root 发现和 spawn；client 只消费 spawn() 结果。
 */
export type LspServer = {
  /** 稳定标识，也是配置/缓存键（如 "typescript"、"gopls"）。 */
  id: string;
  /** 展示名；缺省时回退到 id。 */
  name?: string;
  /** 是否为内置 catalog server（false 或缺省 = 用户自定义），供 UI 标记。 */
  builtin?: boolean;
  /** 该 server 定义/覆盖所在的配置层（设置页来源徽标）；缺省视为 builtin。 */
  scope?: "builtin" | "user" | "project";
  /** 该 server 负责的文件扩展名集合（含点，如 ".ts"）；用于路由匹配。 */
  extensions: string[];
  /**
   * 给定文件路径，返回该 server 应使用的项目根目录（绝对路径）。
   * 返回 undefined 表示该文件不应由本 server 处理（例如 gopls 找不到 go.mod）。
   */
  root(filePath: string): string | undefined;
  /** 在指定 root 下 spawn server 所需的命令/参数/环境/初始化选项。 */
  spawn(root: string): LspSpawnSpec;
  /**
   * npx 降级重试命令（可选）。resolveBinOrNpx 的兜底在"解析层"：只有找不到二进制才走
   * npx；但"找到了二进制、initialize 握手却失败"（依赖缺失/版本不兼容）在解析时无法
   * 预判。manager 在握手失败后调用本函数取纯 npx 命令重试一次（npx 缓存里包与依赖
   * 同装，成功率最高）。Node 生态 catalog server 均提供；系统级 server（gopls 等）缺省。
   */
  npxFallback?: (root: string) => LspSpawnSpec;
  /** 二进制缺失时给用户的安装引导（命令或一句话说明）。 */
  installHint?: string;
};

/** spawn 一个 LSP server 进程所需的全部信息。 */
export type LspSpawnSpec = {
  command: string;
  args: string[];
  /** 已完成插值的环境变量；叠加在内核白名单基线之上。 */
  env?: Record<string, string>;
  /**
   * 是否经 shell 启动。默认 false（直接 exec，防注入）。Windows 上解析到的
   * node_modules/.bin/*.cmd shim 必须经 shell 才能运行，此时 resolver 置 true。
   */
  shell?: boolean;
  /** initialize 请求的 initializationOptions，同时用于响应 workspace/configuration。 */
  initializationOptions?: Record<string, unknown>;
};

/**
 * 给 UI / runtime 事件消费的 server 脱敏视图。
 *
 * 不含 env / 命令行里可能带的密钥；只含展示和排障所需信息。
 */
export type LspServerView = {
  id: string;
  name: string;
  status: LspServerStatus;
  /** 该 server 负责的文件扩展名（如 ".ts"），供 UI 展示。 */
  extensions: string[];
  /** 是否为内置 catalog server（false = 用户自定义）。 */
  builtin: boolean;
  /** 该 server 定义/覆盖所在的配置层（设置页来源徽标）。 */
  scope: "builtin" | "user" | "project";
  /** 该 server 当前绑定的项目根（绝对路径），未启动时可能为 undefined。 */
  root?: string;
  /** status==="error" 时的一句话原因。 */
  error?: string;
  /** 二进制缺失时的安装引导。 */
  installHint?: string;
  /** server 通过 window/workDoneProgress 上报的当前进度标题（如 "Loading packages…"）。 */
  progressTitle?: string;
  /**
   * 是否为降级启动：本地/全局安装的 server 握手失败后经 npx 隔离缓存重试成功。
   * UI 可据此提示"正在用 npx 临时副本运行，建议按 installHint 安装本地版本"。
   */
  degraded?: boolean;
};

/** client 向上层（manager）汇报生命周期变化的回调集合。 */
export type LspClientListeners = {
  /** server 状态变化（starting→ready / error）。 */
  onStatus?: (view: LspServerView) => void;
  /** server 通过 window/showMessage 主动提示（可转发到 UI）。 */
  onShowMessage?: (type: LspMessageType, message: string) => void;
  /** server 推送诊断（textDocument/publishDiagnostics）——PR-4 接入。 */
  onPublishDiagnostics?: (uri: string, diagnostics: Diagnostic[]) => void;
  /**
   * server 进程的 stderr / 协议日志逐行回调。用于把完整日志透传到宿主的持久输出面板
   * （VSCode Output channel），而不是只保留截断尾部——这样启动失败时用户能看到完整原因。
   */
  onLog?: (line: string) => void;
};

/** LSP window/showMessage 的消息等级（与协议数值一致）。 */
export enum LspMessageType {
  Error = 1,
  Warning = 2,
  Info = 3,
  Log = 4,
}

/** 已打开文档的同步状态。 */
export type OpenDocument = {
  uri: string;
  languageId: string;
  version: number;
  text: string;
};

/**
 * client 对外暴露的最小能力面。
 *
 * PR-1 只落 initialize/文档同步/hover；后续 PR 在 client 上追加薄封装方法。
 */
export interface LspClient {
  readonly serverId: string;
  readonly root: string;
  /** 是否已完成 initialize 握手。 */
  readonly ready: boolean;
  /** 启动并完成 initialize（幂等）。 */
  start(signal?: AbortSignal): Promise<void>;
  /** 打开或更新一个文档（didOpen / didChange，全量同步）；返回同步后的文档版本号。 */
  syncDocument(path: string, text: string): Promise<number>;
  /** textDocument/hover，0-based 坐标；失败/超时返回 null。 */
  hover(path: string, line: number, character: number, signal?: AbortSignal): Promise<LspHover | null>;
  /** textDocument/definition，返回归一化位置列表；失败/超时返回 undefined。 */
  definition(path: string, line: number, character: number, signal?: AbortSignal): Promise<LspLocation[] | undefined>;
  /** textDocument/references。 */
  references(path: string, line: number, character: number, signal?: AbortSignal): Promise<LspLocation[] | undefined>;
  /** textDocument/implementation。 */
  implementation(path: string, line: number, character: number, signal?: AbortSignal): Promise<LspLocation[] | undefined>;
  /** callHierarchy/incomingCalls（内部先 prepare）。 */
  incomingCalls(path: string, line: number, character: number, signal?: AbortSignal): Promise<LspCallItem[] | undefined>;
  /** callHierarchy/outgoingCalls（内部先 prepare）。 */
  outgoingCalls(path: string, line: number, character: number, signal?: AbortSignal): Promise<LspCallItem[] | undefined>;
  /** textDocument/documentSymbol，归一化为树；失败/超时返回 undefined。 */
  documentSymbol(path: string, signal?: AbortSignal): Promise<LspDocumentSymbol[] | undefined>;
  /** workspace/symbol：跨整个工作区按 query 搜索（含 name/kind，便于上层过滤）。 */
  workspaceSymbol(query: string, signal?: AbortSignal): Promise<LspWorkspaceSymbol[] | undefined>;
  /** v1.2：textDocument/typeDefinition，跳到光标处表达式的类型声明。 */
  typeDefinition(path: string, line: number, character: number, signal?: AbortSignal): Promise<LspLocation[] | undefined>;
  /**
   * v1.2：导出当前 client 已缓存的全部诊断快照（push + pull 合并、去重），
   * 路径转成相对 workspace root 的 POSIX 形式。供 workspace 级诊断聚合使用，
   * 不会主动触发新的分析。
   */
  snapshotDiagnostics(): Array<{ relativePath: string; diagnostics: Diagnostic[] }>;
  /** server 是否声明支持某个 capability（点号路径，如 "referencesProvider"）。 */
  supports(path: string): boolean;
  /** 读取某文件合并去重后的诊断（push + pull 缓存）。 */
  getDiagnostics(path: string): Diagnostic[];
  /**
   * 编辑/写入后 race-to-unblock 等待当前文件诊断（spec §6.3）。
   * @param version 期望的文档版本；push 版本匹配才解锁，避免拿到陈旧诊断。
   */
  waitForDiagnostics(path: string, version: number, signal?: AbortSignal): Promise<Diagnostic[]>;
  /**
   * 确保文件已被 server 初步分析过再发跨文件语义请求（references/definition 等）。
   *
   * tsserver 等 server 在 didOpen 后异步构建项目图，立刻发跨文件查询会拿到不完整结果。
   * 该方法最多等 ~250ms：收到首帧诊断立即返回，超时也返回（不报错）。
   * 已经分析过的文件零开销立即返回。
   */
  ensureFileAnalyzed(path: string, signal?: AbortSignal): Promise<void>;
  /** 优雅关闭：shutdown → exit → 终止进程树。 */
  shutdown(): Promise<void>;
}

/** hover 结果的归一化形状（Markdown 字符串）。 */
export type LspHover = {
  text: string;
  range?: { start: { line: number; character: number }; end: { line: number; character: number } };
};

/** 一个代码位置（跨 server 统一，uri 已转为宿主绝对路径）。 */
export type LspLocation = {
  path: string;
  line: number;
  character: number;
  /** 末尾位置（definition 等带 range 的结果有）。 */
  endLine?: number;
  endCharacter?: number;
};

/** 调用层级中的一个符号（incoming/outgoing calls）。 */
export type LspCallItem = {
  name: string;
  kind: number;
  /** 定义/调用所在位置。 */
  location: LspLocation;
  /** outgoing calls 才有：被调用的符号容器。 */
  containerName?: string;
};

/** documentSymbol 的归一化树节点。 */
export type LspDocumentSymbol = {
  name: string;
  kind: number;
  detail?: string;
  range: { startLine: number; startCharacter: number; endLine: number; endCharacter: number };
  selectionRange: { startLine: number; startCharacter: number };
  children: LspDocumentSymbol[];
};

/**
 * workspace/symbol 的归一化结果。
 *
 * 比 LspLocation 多带 name/kind/containerName：workspace symbol 的标准返回形状是
 * SymbolInformation（含符号名与 LSP SymbolKind 数值），v1.2 的 kind 过滤和展示都需要这两个字段。
 */
export type LspWorkspaceSymbol = LspLocation & {
  name: string;
  /** LSP SymbolKind 数值（1=File … 26=TypeParameter）。 */
  kind: number;
  containerName?: string;
};

/** initialize 超时（毫秒）。gopls/rust-analyzer 首次索引可能很慢。 */
export const INITIALIZE_TIMEOUT_MS = 45_000;
/**
 * npx 路径的 initialize 超时（毫秒）。npx 首次运行要把 server 及其依赖下载进隔离缓存
 * （国内网络慢），45s 容易把"下载慢"误判成"启动失败"，故单独放宽到 120s。
 */
export const NPX_INITIALIZE_TIMEOUT_MS = 120_000;
/** 普通业务请求超时（毫秒）。 */
export const REQUEST_TIMEOUT_MS = 10_000;
/**
 * shutdown 握手超时（毫秒）。协议要求 server 必须响应，但卡死的 server 可能永不响应；
 * 超时后直接强杀进程树，避免重载窗口时留下 detached 孤儿进程。取 1.5s：正常 server
 * 几乎瞬间响应，只在异常时触发。
 */
export const SHUTDOWN_TIMEOUT_MS = 1_500;

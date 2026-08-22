/**
 * v0.21 配置系统类型定义。
 *
 * 设计分两层：
 * - {@link Config}：用户在 warpcode.jsonc 里写的"原始"结构（partial、可缺省）。
 *   项目级和全局级 jsonc 使用完全相同的 schema，区别只在文件路径和合并优先级。
 * - {@link ResolvedConfig}：loader 经 catalog→全局→项目→环境变量合并、凭证解析、
 *   模型解析后产出的"运行时"结构，内核模块只消费它，不再自己读 process.env。
 *
 * 密钥不出现在任何一层 Config 字段里——明文 key 只进 auth.json（0600）或环境变量，
 * 这是有意设计：让 warpcode.jsonc 可以不加思索地 git add。
 */
import type { PermissionConfig, PermissionPolicy } from "../permissions/types.js";
import type { LlmProvider } from "../llm/provider.js";
import type { SearchProviderId } from "../web/search-provider.js";

/** 解析后的 "provider/model" 引用。 */
export type ModelRef = { providerId: string; modelId: string };

/** Adapter 类型联合。v0.21 只有 openai-compatible；未来可扩展 "anthropic" 等。 */
export type ProviderApi = "openai-compatible";

/** shell 选择；"auto" 表示按平台探测。 */
export type ShellPreference = "auto" | "bash" | "git-bash" | "wsl" | "powershell";

/**
 * 用户在 jsonc 中声明的单个模型配置。
 *
 * models map 的 key 是模型在本 provider 内的别名（也是 `provider/model` 引用里用的名字）；
 * `id` 是真正传给上游 API 的模型 ID，省略时上游 ID 等于别名。
 */
export type ModelConfig = {
  /** 上游模型 ID；缺省时用别名（map key）作为上游 ID。 */
  id?: string;
  /** 人类可读显示名。 */
  name?: string;
  /** 上下文 / 输出上限；catalog 提供默认值，用户可 patch 覆盖。 */
  limit?: { context?: number; input?: number; output?: number };
};

/**
 * 单个 provider 的用户配置（partial patch 语义）。
 *
 * 内置 provider 可以写空对象 `{}` 表示"用 catalog 默认值 + 从 auth.json/env 读 key"；
 * 完全自定义 provider 必须提供 `api` 和 `baseURL`。
 */
export type ProviderConfig = {
  /** 显示名，缺省用 catalog name 或 provider id。 */
  name?: string;
  /** Adapter 类型。内置 provider 由 catalog 提供；自定义 provider 必填。 */
  api?: ProviderApi;
  baseURL?: string;
  /**
   * 按声明顺序查找的环境变量名；第一个非空值作为该 provider 的 key。
   * 未声明时用 catalog 为内置 provider 约定的变量名。
   */
  env?: string[];
  /** 附加到每个请求的静态 headers/body（支持受限 ${env:VAR} 插值，在加载期解析；旧 {env:VAR} 向后兼容）。 */
  request?: { headers?: Record<string, string>; body?: Record<string, unknown> };
  /** 用户声明的模型；key 是模型别名。 */
  models?: Record<string, ModelConfig>;
};

/** 单个 agent（主 agent / 子 agent / 未来标题生成）的模型绑定。 */
export type AgentModelConfig = {
  /** "provider/id" 形式的模型引用。 */
  model: string;
};

/** 功能开关（从散落的 WARPCODE_DISABLE_* 收拢）。 */
export type FeaturesConfig = {
  memory: boolean;
  todo: boolean;
  hooks: boolean;
  projectInstructions: boolean;
  webSearch: boolean;
  /** v1.1 LSP 语义工具 + 编辑后诊断注入。本地、不联网，默认开启。 */
  lsp: boolean;
  /** v1.2 项目文件索引 + find_file 模糊查找。本地、不联网，默认开启。 */
  projectIndex: boolean;
  /** v1.2 项目全貌静态段 + project_overview 工具。本地、不联网，默认开启。 */
  projectOverview: boolean;
  /** v1.2 lsp_diagnostics 主动查询工具 + workspace 诊断动态段。本地、不联网，默认开启。 */
  lspDiagnostics: boolean;
  /**
   * v1.2.2 跨项目 reference 挂载（local + git）。reference 目录不可写，
   * 不依赖网络（git 物化在启动时一次完成），但 git clone 会访问网络。
   * 默认 false（实验性）——涉及外部目录，安全敏感，需用户显式开启。
   */
  references: boolean;
};

/**
 * 本地路径 reference（v1.2.2）。
 *
 * 直接复用工作区外的本地目录，不做网络访问；绝对路径或相对 workspace root 的路径。
 */
export type LocalReferenceConfig = {
  name: string;
  type: "local";
  /** 相对 workspace root 的路径或绝对路径。相对路径在 ReferenceService 启动时被 resolve 为绝对路径。 */
  path: string;
  /** 给模型看的描述；缺失时该 reference 不注入 <available_references> 段但仍纳入权限白名单。 */
  description?: string;
  /** 预留字段，本期不参与过滤（与 opencode 对齐）。 */
  hidden?: boolean;
};

/**
 * Git reference（v1.2.2）。
 *
 * 首次启动时按 branch clone 到 ~/.warpcode/repos/<host>/<path>[@<branch>]；
 * 后续启动走 fetch + reset --hard origin/<branch>（newest-wins）。
 * 关 features.references 不删缓存。
 */
export type GitReferenceConfig = {
  name: string;
  type: "git";
  /**
   * 仓库 URL。支持 4 种格式：
   * - 完整 HTTPS/SSH URL（如 `https://github.com/org/repo.git`、`git@github.com:org/repo.git`）
   * - `github:owner/repo`（默认 github.com）
   * - `owner/repo`（默认 github.com）
   * - `git@host:path` SCP 格式
   */
  url: string;
  /** git 分支；缺省 "main"。 */
  branch?: string;
  description?: string;
  hidden?: boolean;
};

/** 单个 reference 的用户配置（v1.2.2）。 */
export type ReferenceConfig = LocalReferenceConfig | GitReferenceConfig;

/**
 * 合并并解析后的单个 reference（运行时形态）。
 *
 * 与 ReferenceConfig 的区别：git branch 已归一为必有值（缺省 "main"）；
 * path 在 service 启动时 resolve 为绝对路径（运行时不再做相对路径解析）。
 */
export type ResolvedReference = (
  | { name: string; type: "local"; path: string; description: string | null; hidden: boolean }
  | {
      name: string;
      type: "git";
      url: string;
      branch: string;
      description: string | null;
      hidden: boolean;
    }
);

/** 运行时调优参数。 */
export type RuntimeConfig = {
  /** null = 按 model 自动匹配；数字强制覆盖 context window。 */
  contextWindow: number | null;
  shell: ShellPreference;
  contextDebug: boolean;
};

/** 网络检索结构化配置（替代 WARPCODE_WEB_SEARCH_*）。 */
export type WebSearchConfig = {
  provider: SearchProviderId;
  baseURL?: string;
  /** 引用 auth.json 里的凭证 id；省略时用 provider 名作为凭证 id。 */
  credentialRef?: string;
};

/**
 * Deferred tools 自适应阈值（v1.0 MCP，spec §3.7）。
 *
 * 全量实体化（不启用 deferred）当且仅当两个条件同时满足：
 *   1. 所有 MCP 工具 schema 估算总 token < deferThreshold；
 *   2. 全量实体化后工具总数（内置 + MCP）≤ deferToolCountCap。
 * 任一不满足就启用 deferred（模型经 tool_search 按需加载 schema）。
 * 两个维度都可独立用 -1 关闭；deferThreshold=0 表示强制全部 defer。
 */
export type McpRuntimeConfig = {
  /** MCP schema token 上限；默认 4000；0=强制全部 defer；-1=不看 token。 */
  deferThreshold: number;
  /** 实体化后工具总数上限（含内置）；默认 25；-1=不看数量。 */
  deferToolCountCap: number;
};

/**
 * 单个 MCP server 配置（warpcode.jsonc 的 mcp.servers 段）。
 *
 * stdio（本地子进程）与 http（远程 Streamable HTTP）的判别联合：
 * 有 command 走 stdio，有 url 走 http。
 */
export type McpServerConfig =
  | {
      transport: "stdio";
      /** 可执行文件，如 "npx"；不经 shell 包装，直接 spawn。 */
      command: string;
      /** 命令参数；缺省 []。 */
      args?: string[];
      /**
       * 传给子进程的环境变量；支持 ${env:VAR} 插值（旧 {env:VAR} 兼容）。
       * 只透传这里声明的 + 最小基线（PATH/HOME/...），不继承整个 process.env。
       */
      env?: Record<string, string>;
      /** 子进程工作目录；缺省 workspace root。 */
      cwd?: string;
      /** 缺省 true；false 表示禁用但保留配置。 */
      enabled?: boolean;
    }
  | {
      transport: "http";
      /** Streamable HTTP endpoint。 */
      url: string;
      /** 每次连接附带的 HTTP 头；支持 ${env:VAR} 插值（如 Authorization，旧 {env:VAR} 兼容）。 */
      headers?: Record<string, string>;
      enabled?: boolean;
      /** 配置后走 OAuth 2.1 PKCE 授权（spec §9）；不配则用静态 headers。 */
      oauth?: {
        /** 已注册的 client id；缺省时走 RFC 7591 动态客户端注册。 */
        clientId?: string;
        /** 本地 loopback 回调端口；缺省随机可用端口。 */
        callbackPort?: number;
        /** OAuth Server Metadata 地址；缺省走 RFC 8414 .well-known 自动发现。 */
        authServerMetadataUrl?: string;
      };
    };

/** MCP 顶层配置（warpcode.jsonc 的 "mcp" 段）。 */
export type McpConfig = {
  /** server 定义表；key 是 server id（也是工具名前缀的来源）。 */
  servers: Record<string, McpServerConfig>;
  /** deferred tools 自适应调优；缺省值见 DEFAULT_MCP_RUNTIME。 */
  runtime?: Partial<McpRuntimeConfig>;
};

/**
 * 合并并插值后的单个 MCP server（运行时形态）。
 *
 * 与原始 McpServerConfig 的区别：args/env/headers 已填默认值并完成环境变量插值，
 * enabled 已归约为布尔；额外带 source 标识来源（决定是否预信任，spec §5.2）。
 */
export type ResolvedMcpServerConfig =
  | {
      transport: "stdio";
      id: string;
      source: McpServerSource;
      command: string;
      args: string[];
      env: Record<string, string>;
      cwd?: string;
      enabled: boolean;
    }
  | {
      transport: "http";
      id: string;
      source: McpServerSource;
      url: string;
      headers: Record<string, string>;
      enabled: boolean;
      oauth?: {
        clientId?: string;
        callbackPort?: number;
        authServerMetadataUrl?: string;
      };
    };

/** server 配置来源：决定信任策略（全局预信任，项目级需审批）。 */
export type McpServerSource = "project-jsonc" | "global-jsonc" | "mcp-json";

/** 合并并解析后的 MCP 配置（运行时形态）。 */
export type ResolvedMcpConfig = {
  servers: Record<string, ResolvedMcpServerConfig>;
  runtime: McpRuntimeConfig;
};

/** MCP deferred 自适应的默认阈值（spec §3.7）。 */
export const DEFAULT_MCP_RUNTIME: McpRuntimeConfig = {
  deferThreshold: 4000,
  deferToolCountCap: 25,
};

/**
 * 单个 LSP server 配置（warpcode.jsonc 的 lsp.servers 段，v1.1）。
 *
 * catalog 内置 24 个 server；这里的条目按 id 做 partial patch 覆盖内置项
 * （enabled / extensions / command / args / env），未知 id 则成为自定义 server。
 * 自定义 server 必须非空 command + 非空 extensions，否则 schema 校验报错。
 */
export type LspServerConfig = {
  /** false 时禁用该 server（内置或自定义）。默认 true。 */
  enabled?: boolean;
  /** 覆盖启动命令（自定义 server 必填）。 */
  command?: string;
  /** 覆盖命令参数。 */
  args?: string[];
  /** 覆盖/声明负责的扩展名（含点，如 ".ts"）；自定义 server 必填。 */
  extensions?: string[];
  /** 额外环境变量；叠加在内核白名单基线之上。 */
  env?: Record<string, string>;
  /** initialize.initializationOptions。 */
  initialization?: Record<string, unknown>;
};

/** LSP 顶层配置（warpcode.jsonc 的 "lsp" 段）。 */
export type LspConfig = {
  servers?: Record<string, LspServerConfig>;
};

/**
 * 内置 catalog 的 server id 集合。
 *
 * schema 据此区分"内置 server 的 partial 覆盖"（可只写 enabled/extensions）和
 * "自定义 server"（必须提供 command + extensions）。与 src/lsp/catalog/builtin.ts
 * 保持同步（稳定 id，改动极小）。
 */
export const BUILTIN_LSP_SERVER_IDS = new Set([
  "typescript", "gopls", "pyright", "rust-analyzer", "clangd", "lua",
  "zls", "ruby-lsp", "elixir-ls", "sourcekit", "svelte", "vue", "bash", "yaml",
  "eslint", "oxlint", "biome", "deno", "astro", "prisma", "terraform",
  "dockerfile", "intelephense", "dart",
]);

/**
 * 配置条目的来源作用域，供设置页合并视图渲染来源徽标。
 * - builtin：仅来自 catalog 默认（用户未自定义）；
 * - user：来自全局 ~/.warpcode/warpcode.jsonc；
 * - project：来自项目 .warpcode/warpcode.jsonc（两层都有时 project 胜出，标 project）。
 */
export type ConfigScope = "builtin" | "user" | "project";

/** 合并并插值后的单个 LSP server（运行时形态）。 */
export type ResolvedLspServerConfig = {
  /** 内置 catalog id，或自定义 server 的 id。 */
  id: string;
  enabled: boolean;
  command?: string;
  args: string[];
  extensions: string[];
  env: Record<string, string>;
  initialization?: Record<string, unknown>;
  /** true 表示这是 catalog 内置 server（可被部分覆盖）。 */
  builtin: boolean;
  /** 该 server 定义/覆盖所在的配置层（设置页来源徽标用）。 */
  scope: ConfigScope;
};

/** 合并并解析后的 LSP 配置（运行时形态）。 */
export type ResolvedLspConfig = {
  servers: ResolvedLspServerConfig[];
  /**
   * 用户显式 enabled:false 的内置 server。
   * 这些 server 不进 servers（不构造自定义覆盖），但 catalog 构造默认列表时必须据此跳过，
   * 否则"禁用内置 server"会被默认补回而失效。自定义 server 的 enabled:false 直接丢弃即可。
   * scope 记录禁用声明所在层（user/project），供设置页徽标展示。
   */
  disabledBuiltins: Array<{ id: string; scope: ConfigScope }>;
};

/**
 * warpcode.jsonc 的完整原始结构。
 *
 * 所有字段在用户文件中都可省略（由 catalog/默认策略兜底），但 loader 合并后会产出
 * 一份字段齐全的 ResolvedConfig。
 */
export type Config = {
  /** JSON schema 引用，给编辑器补全用；加载时忽略。 */
  $schema?: string;
  /** 默认模型，"provider/model" 引用语法。 */
  model?: string;
  providers?: Record<string, ProviderConfig>;
  agents?: Record<string, AgentModelConfig>;
  permissions?: PermissionConfig;
  features?: Partial<FeaturesConfig>;
  runtime?: Partial<RuntimeConfig>;
  webSearch?: WebSearchConfig;
  /** v1.0 MCP server 注册表与 deferred 自适应调优。 */
  mcp?: McpConfig;
  /** v1.1 LSP server 覆盖/自定义。 */
  lsp?: LspConfig;
  /** v1.2.2 跨项目 reference 列表（local + git）。 */
  references?: ReferenceConfig[];
};

/**
 * auth.json 凭证联合类型。
 *
 * `api_key` 用于 LLM provider / 搜索 provider 的静态密钥。
 * `oauth` 用于 v1.0 MCP 远程 HTTP server 的 OAuth 2.1 PKCE 令牌（access/refresh
 * + 过期时间 + 关联的 client/server）。令牌存取经 0600 的 auth.json，
 * 与 api_key 同一安全边界。
 */
export type Credential =
  | { type: "api_key"; key: string }
  | {
      type: "oauth";
      /** OAuth access token（Bearer 凭据）。 */
      accessToken: string;
      /** 刷新令牌；server 不返回 refresh_token 时缺失。 */
      refreshToken?: string;
      /** ISO 时间戳；缺失表示不过期或未知。 */
      expiresAt?: string;
      /** 动态/静态注册的 client id；缺失表示未使用动态注册。 */
      clientId?: string;
      /** 关联的 MCP server URL，用于区分不同 server 的 OAuth 凭据。 */
      serverUrl: string;
    };

/** auth.json 文件结构（纯 JSON，不支持注释）。 */
export type AuthFile = {
  version: 1;
  credentials: Record<string, Credential>;
};

/**
 * 合并并解析后的单个模型（运行时形态）。
 */
export type ResolvedModel = {
  /** 已实例化的 provider adapter。 */
  provider: LlmProvider;
  providerId: string;
  /** "provider/model" 引用里的 model 别名。 */
  modelId: string;
  /** 真正传给上游 API 的模型 ID（可能经 ModelConfig.id 映射）。 */
  upstreamModelId: string;
  contextWindow: number;
  /**
   * 单次生成的最大输出 token 数（来自 model.limit.output）。
   * undefined 表示未声明：上下文裁剪用默认预留（20K），请求里不传 max_tokens（交由上游默认）。
   */
  maxOutputTokens?: number;
};

/**
 * 合并并解析后的单个 provider（运行时形态）。
 *
 * 与原始 ProviderConfig 的区别：catalog 默认值已填入、{env:} 插值已解析为字面值、
 * 凭证已查找到（或标记 missing）。
 */
export type ResolvedProviderConfig = {
  id: string;
  name: string;
  api: ProviderApi;
  baseURL: string;
  /** 解析后实际用于请求的 headers（插值已替换为字面值）。 */
  headers: Record<string, string>;
  /** 解析后实际用于请求的 extra body。 */
  body: Record<string, unknown>;
  models: Record<string, Required<Pick<ModelConfig, "limit">> & Omit<ModelConfig, "limit">>;
  /** 该 provider 解析到的 api key；本地无 key provider（如 ollama）可为 undefined。 */
  apiKey?: string;
  /** true 表示该 provider 需要 key 但没找到（惰性失败标记）。 */
  missingCredential: boolean;
  /** true 表示该 provider 本来就不需要 key（如本地 ollama）；UI 应隐藏凭证操作。 */
  keyless: boolean;
  /**
   * 全局 context window 强制覆盖（来自 runtime.contextWindow）。
   * loader 在解析时把运行时覆盖值灌到每个 provider，adapter 构造时读取。
   */
  contextWindowOverride: number | null;
};

/**
 * 一个可供用户在 chat 头部模型选择器里挑选的模型。
 *
 * 来源于 catalog 内置模型清单 + jsonc 里 `providers.<id>.models` 声明的模型，
 * 再并上当前生效的默认模型（即使它没在 models map 里显式声明，也保证出现在列表里）。
 * 模型名不做白名单——用户还可以在选择器里自定义输入任意 `provider/modelId`。
 */
export type SelectableModel = {
  /** 规范引用 "providerId/modelId"，选中后原样回传给 runtime.setModel。 */
  ref: string;
  providerId: string;
  modelId: string;
  /**
   * 真正发给上游 API 的模型 id（可能经 ModelConfig.id 映射）。下拉按
   * `providerId + upstreamModelId` 去重，避免"别名"和"裸写上游 id"指向同一模型时重复出现。
   */
  upstreamModelId: string;
  /** provider 显示名（来自 catalog 或 jsonc 的 name）。 */
  providerName: string;
  /** 模型显示名（catalog/jsonc 的 name），缺省时 UI 回退显示 modelId。 */
  modelName?: string;
  /** 该 provider 是否解析到有效凭证；无凭证时 UI 应禁用或提示去设置 key。 */
  hasCredential: boolean;
};

/** 单个 provider 的凭证状态，供设置页下拉 / `config show` 使用。 */
export type ProviderStatus = {
  id: string;
  name: string;
  /** 该 provider 解析后的 baseURL（catalog 默认值或自定义值），供设置页展示/回显。 */
  baseURL: string;
  /** 是否解析到有效凭证（本地无 key provider 恒为 true）。 */
  hasCredential: boolean;
  /** true 表示这是 catalog 内置 provider。 */
  builtin: boolean;
  /**
   * 该 provider 定义所在的配置层：catalog 内置且未被任何 jsonc 覆盖=builtin；
   * 仅全局 jsonc 定义=user；项目 jsonc 定义（或覆盖了内置/全局）=project。
   * orphan 凭证无定义层，恒为 builtin 兜底（UI 不展示其徽标）。
   */
  scope: ConfigScope;
  /** true 表示该 provider 不需要 key（如本地 ollama）；UI 隐藏 Add/Remove key。 */
  keyless: boolean;
  /**
   * true 表示这条记录只来自 auth.json（用户存了 key，但 catalog/jsonc 里都没定义该 provider）。
   * 孤儿凭证只应出现在 Credentials tab（供查看/删除 key），不能在 Project config tab
   * 伪装成"已定义的厂商"——它不在 warpcode.jsonc 里，也没有 baseURL。
   */
  orphan: boolean;
};

/** 合并并解析后的完整运行时配置。内核模块只消费这个结构。 */
export type ResolvedConfig = {
  /** 默认模型引用字符串（"provider/model"）；未配置时为空串。 */
  model: string;
  providers: Record<string, ResolvedProviderConfig>;
  /**
   * providerId → 已实例化 LlmProvider 的注册表。
   *
   * 由 loader 在解析完凭证后构建；缺凭证的 provider 不入库（惰性失败）。
   * 不是 JSON 可序列化数据，但放在 ResolvedConfig 里让 agent loop / subagent
   * 经同一对象拿到 adapter，符合"内核只消费 ResolvedConfig"的约束。
   */
  registry: Map<string, LlmProvider>;
  agents: Record<string, AgentModelConfig>;
  /** 已解析的权限策略（mode + rules）。 */
  permissions: PermissionPolicy;
  features: FeaturesConfig;
  runtime: RuntimeConfig;
  webSearch?: WebSearchConfig;
  /** v1.0 解析后的 MCP 配置（servers 已插值、enabled 归约，runtime 填默认值）。 */
  mcp: ResolvedMcpConfig;
  /** v1.1 解析后的 LSP 配置（catalog 合并、enabled 归约、过滤后的 server 列表）。 */
  lsp: ResolvedLspConfig;
  /** v1.2.2 解析后的 reference 列表（git branch 已归一为必有值）。 */
  references: ResolvedReference[];
};

/** 配置校验错误（带 JSON 路径，供设置页实时校验展示）。 */
export type ConfigValidationError = {
  /** 点分路径，如 "providers.internal.baseURL"。 */
  path: string;
  message: string;
};

/** 内置 feature 开关的默认值（全部开启）。 */
export const DEFAULT_FEATURES: FeaturesConfig = {
  memory: true,
  todo: true,
  hooks: true,
  projectInstructions: true,
  webSearch: false,
  lsp: true,
  projectIndex: true,
  projectOverview: true,
  lspDiagnostics: true,
  references: false,
};

/** 内置 runtime 默认值。 */
export const DEFAULT_RUNTIME: RuntimeConfig = {
  contextWindow: null,
  shell: "auto",
  contextDebug: false,
};

/** context window 全局兜底值（未声明模型时使用，并打印 info 提示）。 */
export const FALLBACK_CONTEXT_WINDOW = 128_000;

/** provider id 必须匹配的格式：小写字母、数字、连字符。 */
export const PROVIDER_ID_PATTERN = /^[a-z0-9-]+$/;

/**
 * reference name 必须匹配的格式：小写字母开头，后续小写字母/数字/连字符。
 * 与 provider id 格式一致（kebab-case），保证在 @-语法里无歧义。
 */
export const REFERENCE_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/**
 * 多级 .env 加载。
 *
 * 优先级（从高到低）：
 *   1. 真实 shell 环境变量（process.env 已有值，永远不被文件覆盖）
 *   2. <cwd>/.env（项目级配置）
 *   3. ~/.agentloom/.env（用户全局配置，作为兜底）
 *
 * 全局安装（`npm install -g agent-loom`）后用户可能在任何目录敲 `warpcode`，
 * 只找 <cwd>/.env 会导致没有项目级 .env 时启动失败。三级查找让用户可以把
 * API Key 统一放在 ~/.agentloom/.env，同时项目级 .env 仍能覆盖。
 *
 * 不用 `import "dotenv/config"` 的原因：它只加载 <cwd>/.env，且不支持多文件合并。
 * 这里改成 dotenv.parse + 手工合并，明确控制优先级。
 *
 * 注意：这段加载逻辑必须放在所有其他 import 之前执行（副作用 import 按源码顺序
 * 同步执行），确保下游模块在首次读取 process.env 时已经拿到 .env 值。
 */
import dotenv from "dotenv";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AgentLoomError } from "../utils/errors.js";
import type { LlmProviderId } from "../llm/provider.js";
import type { SearchProviderId } from "../web/search-provider.js";

function parseEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  try {
    return dotenv.parse(readFileSync(path));
  } catch {
    // 读不到 / 解析失败的 .env 不应阻塞启动：当作该文件不存在，
    // 让后续的必填校验给出清晰的"缺哪个变量"错误，而不是抛 IO 异常。
    return {};
  }
}

const globalEnvFile = parseEnvFile(join(homedir(), ".agentloom", ".env"));
const projectEnvFile = parseEnvFile(join(process.cwd(), ".env"));
// 项目级覆盖全局级；两者都不覆盖真实 shell 环境变量。
for (const [key, value] of Object.entries({ ...globalEnvFile, ...projectEnvFile })) {
  if (process.env[key] === undefined) {
    process.env[key] = value;
  }
}

/**
 * v0.1 阶段支持的默认 provider。
 *
 * 这里使用 OpenAI-compatible 协议作为默认值，而不是写死某个具体模型服务。
 * 这样 CLI 和 main loop 只理解 AgentLoom 的统一配置，不关心底层模型服务是谁。
 */
const DEFAULT_PROVIDER: LlmProviderId = "openai-compatible";

/**
 * v0.1 不给模型名和 base URL 设具体默认值。
 *
 * 原因是 AgentLoom 当前采用 provider-neutral 配置设计：项目不应该在核心配置层
 * 假设用户一定使用某个具体服务。用户需要在 `.env` 中显式声明实际模型和地址。
 */
const REQUIRED_ENV_MESSAGE =
  "Missing AgentLoom LLM configuration. Please set AGENT_LOOM_API_KEY, AGENT_LOOM_MODEL, and AGENT_LOOM_BASE_URL.";

const SETUP_HINT =
  "Copy .env.example to .env and fill in AGENT_LOOM_API_KEY, AGENT_LOOM_MODEL, and AGENT_LOOM_BASE_URL. See docs/quickstart.md.";

/**
 * AgentLoom v0.1 运行时需要的 LLM 配置。
 *
 * 这些字段都使用 `AGENT_LOOM_*` 前缀，避免把 harness 的配置接口绑定到具体模型服务。
 * provider adapter 可以在内部把这些值映射到 SDK 需要的参数。
 */
export type AgentLoomEnv = {
  provider: LlmProviderId;
  apiKey: string;
  model: string;
  baseUrl: string;

  /**
   * 可选的网络检索配置。
   *
   * v0.6.1 起，web_search / web_fetch 是可选能力：只有配置了 webSearchProvider 才会启用
   * 这两个工具。三个字段都使用 `AGENT_LOOM_WEB_SEARCH_*` 前缀，和模型配置一样保持
   * provider-neutral，不让具体搜索服务细节泄漏到 harness 核心。
   */
  webSearch?: WebSearchEnv;

  /**
   * 可选：强制覆盖模型的 context window 大小。
   *
   * v0.8 Context Manager 会根据这个值计算裁剪阈值。如果未设置，会根据模型名称
   * 从已知列表中匹配，或使用默认值 128K。
   *
   * 当使用非标准模型、自建模型、或者想保守地限制上下文大小时，可以设置这个值。
   */
  contextWindow?: number;
};

/** 网络检索相关配置；仅在用户配置了搜索 provider 时存在。 */
export type WebSearchEnv = {
  /** 搜索服务商，例如 tavily。决定工厂创建哪个 SearchProvider 实现。 */
  provider: SearchProviderId;
  /** 访问搜索服务的 API key。 */
  apiKey: string;
  /** 可选：覆盖搜索服务默认 API 地址，用于代理 / 自建网关 / 国内中转。 */
  baseUrl?: string;
};

/**
 * 从环境变量读取 AgentLoom 配置。
 *
 * 这里是配置读取的唯一入口。CLI、main loop、session log 等模块不应该直接访问
 * `process.env.AGENT_LOOM_API_KEY`，否则会让配置细节泄漏到 harness 核心逻辑中。
 */
export function loadEnv(): AgentLoomEnv {
  // 核心 LLM 配置：这四项是运行 agent 的最小必需条件
  const provider = readProvider(process.env.AGENT_LOOM_PROVIDER);
  const apiKey = readRequiredEnv("AGENT_LOOM_API_KEY");
  const model = readRequiredEnv("AGENT_LOOM_MODEL");
  const baseUrl = readRequiredEnv("AGENT_LOOM_BASE_URL");

  // 可选：强制覆盖模型的 context window 大小（v0.8 Context Manager 使用）
  //
  // 未设置时，Context Manager 会根据模型名称从 KNOWN_CONTEXT_WINDOWS 匹配，
  // 未知模型兜底为 128K。当遇到以下场景时，设置这个值：
  // - 使用非标准模型（如私有部署、自建模型）
  // - 使用第三方中转服务，模型名和官方不一致
  // - 想保守地限制上下文大小，避免高成本
  //
  // 环境变量是字符串，需要用 parseInt 转成数字；空值 / 非数字统一转成 undefined，
  // 由下游 getContextWindowSize 走"根据模型名匹配"的默认路径。
  const contextWindowStr = readOptionalEnv("AGENT_LOOM_CONTEXT_WINDOW");
  const contextWindow = contextWindowStr
    ? parseInt(contextWindowStr, 10)
    : undefined;

  return {
    provider,
    apiKey,
    model,
    baseUrl,
    webSearch: readWebSearchEnv(),
    contextWindow,
  };
}

/**
 * 读取 provider 类型。
 *
 * v0.1 只支持 OpenAI-compatible provider，因此如果用户配置了其他值，要尽早给出
 * 明确错误，而不是等到 provider 初始化阶段才失败。
 */
function readProvider(value: string | undefined): LlmProviderId {
  const provider = value?.trim() || DEFAULT_PROVIDER;

  if (provider === "openai-compatible" || provider === "custom") {
    return provider;
  }

  throw new AgentLoomError(
    `Unsupported AGENT_LOOM_PROVIDER: ${provider}. Supported values: openai-compatible, custom.`,
    { hint: "Edit AGENT_LOOM_PROVIDER in your .env file (or remove it to use the default)." },
  );
}

/**
 * 读取必填环境变量，并统一处理缺失值。
 *
 * 这里会 trim 字符串，避免 `.env` 中出现空白字符时被误认为有效配置。
 */
function readRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new AgentLoomError(`${REQUIRED_ENV_MESSAGE} Missing: ${name}.`, {
      hint: SETUP_HINT,
    });
  }

  return value;
}

/**
 * 读取可选环境变量。
 *
 * 与 readRequiredEnv 不同，缺失时返回 undefined 而不是报错；空白同样视为未配置。
 */
function readOptionalEnv(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

/**
 * 读取可选的网络检索配置。
 *
 * 网络检索整体可选：未配置 AGENT_LOOM_WEB_SEARCH_PROVIDER 时返回 undefined，CLI 据此
 * 不注册 web_search / web_fetch 工具，保持开箱即用、零网络依赖。
 *
 * 一旦配置了 provider，就必须同时提供 API key——否则属于“配了一半”的错误配置，
 * 应尽早报明确错误，而不是等到真正调用搜索时才失败。
 */
function readWebSearchEnv(): WebSearchEnv | undefined {
  const provider = readOptionalEnv("AGENT_LOOM_WEB_SEARCH_PROVIDER");

  if (!provider) {
    return undefined;
  }

  if (provider !== "tavily" && provider !== "custom") {
    throw new AgentLoomError(
      `Unsupported AGENT_LOOM_WEB_SEARCH_PROVIDER: ${provider}. Supported values: tavily, custom.`,
      { hint: "Web search is optional — remove AGENT_LOOM_WEB_SEARCH_PROVIDER to disable it." },
    );
  }

  const apiKey = readOptionalEnv("AGENT_LOOM_WEB_SEARCH_API_KEY");

  if (!apiKey) {
    throw new AgentLoomError(
      "AGENT_LOOM_WEB_SEARCH_PROVIDER is set but AGENT_LOOM_WEB_SEARCH_API_KEY is missing.",
      { hint: "Set AGENT_LOOM_WEB_SEARCH_API_KEY, or remove AGENT_LOOM_WEB_SEARCH_PROVIDER to disable web search." },
    );
  }

  return {
    provider,
    apiKey,
    baseUrl: readOptionalEnv("AGENT_LOOM_WEB_SEARCH_BASE_URL"),
  };
}

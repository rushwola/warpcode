/**
 * llm 脏腑：v1 OpenAICompatibleProvider 的窄包装。
 *
 * 不引入 v1 的 provider 工厂（它需要重型 ResolvedProviderConfig，α2 明确不搬配置系统），
 * 而是直接用只吃字面值选项的窄构造 new OpenAICompatibleProvider({apiKey, baseUrl, ...})。
 * model/baseUrl/providerId 从 config 的 llm namespace 读，apiKey 走 credentials 查找链；
 * 配置变化后下一次 streamChat 按签名惰性重建 provider，支撑配置热更场景。
 */
import { OpenAICompatibleProvider } from "../../../llm/openai-compatible.js";
import type {
  LlmMessage,
  LlmProvider,
  LlmStreamEvent,
  LlmToolDefinition,
} from "../../../llm/provider.js";
import type { ConfigZang } from "./config.js";
import type { CredentialsZang } from "./credentials.js";
import type { ServiceFactory } from "../../kernel/index.js";

export interface LlmStreamChatOptions {
  signal?: AbortSignal;
  /**
   * 模型可见的工具 schema 投影（α3）。undefined 时请求不带 tools 字段，
   * 与 α2 纯对话行为逐字节一致；adapter 侧早已消费该字段，此处只做透传。
   */
  tools?: LlmToolDefinition[];
  /**
   * v2.1-L1 人格级模型覆盖（persona.llm.model）。缺省走 config 的 llm.model；
   * provider/baseUrl 仍由 config 决定，人格只选择该 provider 下的具体模型。
   */
  model?: string;
}

/** llm 对外窄接口：段体只看见 streamChat 与 contextWindowSize，看不见 provider 工厂细节。 */
export interface LlmZang {
  streamChat(
    messages: LlmMessage[],
    opts?: LlmStreamChatOptions,
  ): AsyncIterable<LlmStreamEvent>;
  contextWindowSize(model?: string): number;
}

/** 本地无 key 服务（Ollama 等）的占位 key，与 v1 factory 的处理方式一致。 */
const NO_KEY_PLACEHOLDER = "no-key";

export function createLlmZang(): ServiceFactory<LlmZang> {
  return (c) => {
    const config = c.zang.config as ConfigZang;
    const credentials = c.zang.credentials as CredentialsZang;

    let provider: LlmProvider | undefined;
    let cachedSignature = "";

    /** 按当前配置解析 provider；签名不变则复用单例，变了就惰性重建。 */
    const resolveProvider = (): LlmProvider => {
      const baseUrl = String(config.get("llm", "baseUrl") ?? "");
      const model = String(config.get("llm", "model") ?? "");
      const providerId = String(config.get("llm", "providerId") ?? "openai");
      const override = config.get("llm", "contextWindowOverride");
      const contextWindowOverride =
        typeof override === "number" ? override : null;
      const apiKey = credentials.getApiKey(providerId) ?? NO_KEY_PLACEHOLDER;

      const signature = JSON.stringify({ baseUrl, providerId, apiKey, contextWindowOverride });
      if (provider && signature === cachedSignature) return provider;

      if (!baseUrl || !model) {
        throw new Error(
          'llm 配置缺失：请在 warpcode.jsonc 的 llm namespace 设置 "baseUrl" 与 "model"',
        );
      }
      provider = new OpenAICompatibleProvider({
        apiKey,
        baseUrl,
        ...(contextWindowOverride !== null ? { contextWindowOverride } : {}),
      });
      cachedSignature = signature;
      return provider;
    };

    const currentModel = (): string => String(config.get("llm", "model") ?? "");

    return {
      streamChat(messages, opts) {
        const active = resolveProvider();
        // LlmChatRequest 要求 model 字面值；signal 透传实现 abort 全链路。
        return active.streamChat({
          model: opts?.model ?? currentModel(),
          messages,
          ...(opts?.signal ? { signal: opts.signal } : {}),
          // 空数组也不传：空 tools 在部分兼容 provider 处语义不一，统一靠调用方守空。
          ...(opts?.tools && opts.tools.length > 0 ? { tools: opts.tools } : {}),
        });
      },
      contextWindowSize(model) {
        return resolveProvider().getContextWindowSize(model ?? currentModel());
      },
      // 重建语义下旧 provider 无额外连接资源需要释放，留 dispose 占位以便未来扩展。
      dispose() {
        provider = undefined;
        cachedSignature = "";
      },
    };
  };
}

/**
 * llm 脏腑：窄构造参数装配、no-key 占位、配置签名缓存与惰性重建。
 * 用 vi.mock 拦截 OpenAICompatibleProvider 构造，避免真实网络与 SDK 依赖。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmMessage } from "../../../src/llm/provider.js";

// mock 路径相对本测试文件；工厂返回一个可观察构造参数的构造器。
vi.mock("../../../src/llm/openai-compatible.js", () => ({
  OpenAICompatibleProvider: vi.fn(),
}));
import { OpenAICompatibleProvider } from "../../../src/llm/openai-compatible.js";
import { createLlmZang } from "../../../src/v2/plugins/core-zang/llm.js";
import { construct } from "../support/kernel-harness.js";

const Ctor = OpenAICompatibleProvider as unknown as ReturnType<typeof vi.fn>;

function makeConfig(values: Record<string, unknown>) {
  return {
    get: (ns: string, key: string) => (ns === "llm" ? values[key] : undefined),
    getAll: () => ({ ...values }),
  };
}

function makeZang(values: Record<string, unknown>, apiKey?: string) {
  const config = makeConfig(values);
  const credentials = { getApiKey: () => apiKey };
  return construct(createLlmZang(), { config, credentials });
}

beforeEach(() => {
  Ctor.mockReset();
  // 必须用普通 function 而非箭头函数：生产代码以 new OpenAICompatibleProvider(...) 构造，
  // 箭头函数没有 [[Construct]]，vi.fn 套箭头函数会炸 "is not a constructor"。
  Ctor.mockImplementation(function (this: Record<string, unknown>, options: unknown) {
    this.options = options;
    this.streamChat = vi.fn(async function* () {
      yield { type: "message_done", message: { role: "assistant", content: [] } };
    });
    this.getContextWindowSize = vi.fn(() => 128_000);
  });
});

describe("v2 llm 脏腑 窄包装", () => {
  it("用 credentials 的 key 与 config 的 baseUrl 窄构造 provider，并把 model/signal 透传给 streamChat", async () => {
    const zang = makeZang({ baseUrl: "https://x.test/v1", model: "model-a" }, "key-123");
    const ac = new AbortController();
    const messages: LlmMessage[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }];

    // 窄接口给的是 AsyncIterable（非 AsyncIterator），先取迭代器再 next。
    const stream = zang.streamChat(messages, { signal: ac.signal })[Symbol.asyncIterator]();
    await stream.next();

    expect(Ctor).toHaveBeenCalledTimes(1);
    expect(Ctor.mock.calls[0][0]).toMatchObject({ apiKey: "key-123", baseUrl: "https://x.test/v1" });
    const instance = Ctor.mock.instances[0];
    expect(instance.streamChat).toHaveBeenCalledWith(
      expect.objectContaining({ model: "model-a", messages, signal: ac.signal }),
    );
  });

  it("无凭证时用 no-key 占位支撑本地无 key 服务", () => {
    const zang = makeZang({ baseUrl: "http://localhost:11434/v1", model: "local" }, undefined);
    zang.streamChat([]);
    expect(Ctor.mock.calls[0][0].apiKey).toBe("no-key");
  });

  it("缺 baseUrl 或 model 时 loud fail 而不是静默构造", () => {
    const zang = makeZang({ baseUrl: "https://x.test/v1" }, "k");
    expect(() => zang.streamChat([])).toThrow(/llm 配置缺失/);
  });

  it("配置签名不变时复用同一 provider 实例", () => {
    const zang = makeZang({ baseUrl: "https://x.test/v1", model: "m" }, "k");
    zang.streamChat([]);
    zang.streamChat([]);
    expect(Ctor).toHaveBeenCalledTimes(1);
  });

  it("配置变化后下一次 streamChat 惰性重建 provider", () => {
    const values: Record<string, unknown> = { baseUrl: "https://a.test/v1", model: "m" };
    const zang = makeZang(values, "k");
    zang.streamChat([]);
    expect(Ctor).toHaveBeenCalledTimes(1);

    values.baseUrl = "https://b.test/v1";
    zang.streamChat([]);
    expect(Ctor).toHaveBeenCalledTimes(2);
    expect(Ctor.mock.calls[1][0].baseUrl).toBe("https://b.test/v1");
  });

  it("contextWindowSize 委托给 provider", () => {
    const zang = makeZang({ baseUrl: "https://x.test/v1", model: "m" }, "k");
    expect(zang.contextWindowSize()).toBe(128_000);
    expect(Ctor.mock.instances[0].getContextWindowSize).toHaveBeenCalledWith("m");
  });
});

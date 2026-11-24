/**
 * 假 llm 脏腑：把一次模型推理脚本化为可控的 LlmStreamEvent 序列。
 *
 * 两个测试层共用：base 段体单测与 turn-runner 场景测试。除了按脚本吐事件，
 * 还支持 GATE 门闸——流消费到门闸处挂起，模拟"模型正在生成"的在飞状态，
 * 供 abort 测试在流中途发中断信号。门闸与 abort 信号竞速，对齐真实 provider
 * "signal abort 后停止 yield"的行为，测试不用 vi.mock 也能驱动中断分支。
 */
import type {
  LlmMessage,
  LlmStreamEvent,
  LlmToolCallContent,
  LlmToolDefinition,
  LlmUsage,
} from "../../../src/llm/provider.js";
import type { LlmZang } from "../../../src/v2/plugins/core-zang/llm.js";

/** 门闸标记：脚本里的占位事件，流走到这里会等待 gate 被 resolve 或信号 abort。 */
export const GATE = Symbol("fake-llm-gate");

export type ScriptedStreamEvent = LlmStreamEvent | typeof GATE;

export interface FakeLlmRequest {
  messages: LlmMessage[];
  signal?: AbortSignal;
  /** α3：mou 段透传的工具 schema 协议轨，undefined 表示该轮无工具。 */
  tools?: LlmToolDefinition[];
  /** v2.1-L1：persona 的模型覆盖；undefined 表示走 config 默认模型。 */
  model?: string;
}

export interface FakeLlm {
  /** 可直接注册为 llm 脏腑的窄接口实例。 */
  zang: LlmZang;
  /** 每次 streamChat 的入参记录，断言针/段体改写了哪些消息就查它。 */
  requests: FakeLlmRequest[];
  /** 放开 GATE 门闸；幂等。 */
  resolveGate(): void;
}

/** signal 已 abort 时 resolve 的 promise；无 signal 时永不结束（门闸只能靠 resolveGate）。 */
function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return new Promise(() => {});
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) =>
    signal.addEventListener("abort", () => resolve(), { once: true }),
  );
}

export function createFakeLlm(script: ScriptedStreamEvent[]): FakeLlm {
  const requests: FakeLlmRequest[] = [];
  // 禁用 Promise.withResolvers（ES2022 lib 无类型）：裸 Promise 存 resolve。
  let gateResolve: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    gateResolve = resolve;
  });

  const zang: LlmZang = {
    async *streamChat(messages, opts) {
      // 快照而非存引用：fu 段随后会往同一个 qi.messages 数组继续 push assistant，
      // 存引用会让"请求时刻发了什么"在断言时被后续 mutation 污染。
      requests.push({
        messages: [...messages],
        signal: opts?.signal,
        // 记录协议轨快照：α3 双轨一致性测试据此断言 tools 字段与目录消息 schema 相等。
        tools: opts?.tools,
        // v2.1-L1：记录 persona 模型覆盖。
        model: opts?.model,
      });
      for (const event of script) {
        if (event === GATE) {
          // 真实 provider 在 abort 时会断开底层流；门闸与信号竞速复刻这一行为，
          // 竞速结束后若脚本已无后续事件，for-await 自然耗尽，由 mou 段补 abort 检查。
          await Promise.race([gate, waitForAbort(opts?.signal)]);
          continue;
        }
        yield event;
      }
    },
    // 段体不读 contextWindowSize（β1 裁剪才用），给个固定值满足接口即可。
    contextWindowSize: () => 128_000,
  };

  return { zang, requests, resolveGate: () => gateResolve() };
}

/** 构造最常见脚本：text_delta 序列 + 可选工具调用 + message_done + 可选 usage。 */
export function textScript(options: {
  textChunks?: string[];
  toolCalls?: LlmToolCallContent[];
  message: LlmMessage;
  usage?: LlmUsage;
}): LlmStreamEvent[] {
  const events: LlmStreamEvent[] = [];
  for (const text of options.textChunks ?? []) {
    events.push({ type: "text_delta", text });
  }
  for (const toolCall of options.toolCalls ?? []) {
    events.push({ type: "tool_call_done", toolCall });
  }
  events.push({ type: "message_done", message: options.message });
  if (options.usage) events.push({ type: "usage", usage: options.usage });
  return events;
}

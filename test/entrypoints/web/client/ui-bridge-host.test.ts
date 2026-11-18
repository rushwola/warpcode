/**
 * UiBridgeHost 宿主路由测（β3 M4，spec §7.4）：node 环境裸跑，零 DOM。
 * 协议形状的安全判定归 bridge-protocol 纯函数测，这里钉宿主接线——
 * 握手排队、fan-out、属主隔离、指令代发配对、畸形 warn 不伤及生命周期。
 */
import { describe, expect, it } from "vitest";
import {
  UiBridgeHost,
  type BridgeFrameWindow,
  type BridgeHostWindow,
  type BridgeMessageEvent,
  type BridgeStorePort,
} from "../../../../src/entrypoints/web/client/src/lib/ui-bridge-host.js";
import type { BridgeCommand } from "../../../../src/entrypoints/web/client/src/lib/bridge-protocol.js";
import type { ProjectionEvents } from "../../../../src/v2/contract/events.js";

/** 假宿主窗口：截获 message 监听器，deliver 模拟一次 postMessage 到达。 */
class FakeHostWindow implements BridgeHostWindow {
  private listener: ((event: BridgeMessageEvent) => void) | null = null;

  addEventListener(_type: "message", listener: (event: BridgeMessageEvent) => void): void {
    this.listener = listener;
  }

  removeEventListener(): void {
    this.listener = null;
  }

  /** 监听器是否仍挂着：dispose 摘除断言用。 */
  get listening(): boolean {
    return this.listener !== null;
  }

  deliver(data: unknown, source: unknown): void {
    this.listener?.({ data, source });
  }
}

/** 假 iframe contentWindow：记下所有出站帧。 */
class FakeFrameWindow implements BridgeFrameWindow {
  readonly sent: unknown[] = [];

  postMessage(frame: unknown): void {
    this.sent.push(frame);
  }

  /** 测试断言助手：按 type 收窄出站帧。 */
  framesOf(type: string): unknown[] {
    return this.sent.filter((frame) => (frame as { type?: string }).type === type);
  }
}

/** 假 store 端口：记录投影订阅、代发指令与失败注入。 */
class FakeBridgeStore implements BridgeStorePort {
  private readonly handlers = new Map<string, Set<(payload: unknown) => void>>();
  readonly sent: BridgeCommand[] = [];
  failure: Error | null = null;

  onProjectionEvent<K extends keyof ProjectionEvents>(
    event: K,
    handler: (payload: ProjectionEvents[K]) => void,
  ): () => void {
    const name = event as string;
    let set = this.handlers.get(name);
    if (!set) {
      set = new Set();
      this.handlers.set(name, set);
    }
    set.add(handler as (payload: unknown) => void);
    return () => set!.delete(handler as (payload: unknown) => void);
  }

  async sendBridgeCommand(command: BridgeCommand): Promise<void> {
    this.sent.push(command);
    if (this.failure) {
      const error = this.failure;
      this.failure = null;
      throw error;
    }
  }

  emit(event: string, payload: unknown): void {
    this.handlers.get(event)?.forEach((fn) => fn(payload));
  }

  listenerCount(event: string): number {
    return this.handlers.get(event)?.size ?? 0;
  }
}

/** 组装一组测试搭档：假 store/宿主窗口 + 告警收集 + 固定令牌采集。 */
function makeHarness() {
  const store = new FakeBridgeStore();
  const hostWindow = new FakeHostWindow();
  const warnings: string[] = [];
  const host = new UiBridgeHost(store, {
    hostWindow,
    collectTokens: () => ({ "--w-text": "#eeeeee" }),
    warn: (message) => warnings.push(message),
  });
  return { store, hostWindow, warnings, host };
}

/** 登记一个 iframe 搭档并返回其假窗口；frameId 固定便于造帧。 */
function registerFrame(
  host: UiBridgeHost,
  frameId: string,
  plugin: string,
): FakeFrameWindow {
  const frameWindow = new FakeFrameWindow();
  host.register(frameId, plugin, frameWindow);
  return frameWindow;
}

const ready = (frameId: string) => ({ type: "warpcode:ready", frameId });
const subscribe = (frameId: string, events: string[]) => ({
  type: "warpcode:subscribe",
  frameId,
  events,
});
const commandFrame = (frameId: string, requestId: string, command: unknown) => ({
  type: "warpcode:command",
  frameId,
  requestId,
  command,
});

describe("UiBridgeHost：握手与排队", () => {
  it("ready 触发 hello（协议号/插件名/令牌齐全），hello 前的帧排队后按序补处理", () => {
    const { host, hostWindow, store } = makeHarness();
    const frame = registerFrame(host, "f-1", "demo-ui");

    // 握手前先到一订阅一指令：只缓存，store 尚无指令、订阅尚未生效。
    hostWindow.deliver(subscribe("f-1", ["textDelta"]), frame);
    hostWindow.deliver(
      commandFrame("f-1", "r-1", { kind: "abortTurn" }),
      frame,
    );
    expect(store.sent).toHaveLength(0);
    expect(frame.sent).toHaveLength(0);

    hostWindow.deliver(ready("f-1"), frame);

    // hello 是第一帧，形状与令牌采集缝一致。
    expect(frame.sent[0]).toEqual({
      type: "warpcode:hello",
      protocol: 1,
      frameId: "f-1",
      plugin: "demo-ui",
      tokens: { "--w-text": "#eeeeee" },
    });

    // 排队帧补处理：指令已代发，订阅生效后投影帧能 fan-out 进 iframe。
    expect(store.sent).toEqual([{ kind: "abortTurn" }]);
    store.emit("textDelta", { text: "你好" });
    const eventFrames = frame.framesOf("warpcode:event");
    expect(eventFrames).toHaveLength(1);
    expect(eventFrames[0]).toMatchObject({
      frameId: "f-1",
      event: "textDelta",
      payload: { text: "你好" },
    });
  });

  it("空 frameId 登记 loud fail（宿主编程错误，不是外部输入）", () => {
    const { host } = makeHarness();
    expect(() => host.register("", "demo", new FakeFrameWindow())).toThrow();
  });
});

describe("UiBridgeHost：身份与畸形帧（流外隔离，只 warn 不抛）", () => {
  it("未知 source 的消息直接忽略并告警", () => {
    const { host, hostWindow, warnings } = makeHarness();
    const stranger = new FakeFrameWindow();
    expect(() => hostWindow.deliver(ready("f-x"), stranger)).not.toThrow();
    expect(warnings).toHaveLength(1);
    expect(stranger.sent).toHaveLength(0);
  });

  it("frameId 冒名/坏形状帧拒绝：不产生订阅与代发副作用", () => {
    const { host, hostWindow, store, warnings } = makeHarness();
    const frame = registerFrame(host, "f-1", "demo-ui");
    hostWindow.deliver(ready("f-1"), frame);

    // 同一 source 但 frameId 写错：双校验失败。
    hostWindow.deliver(subscribe("f-other", ["textDelta"]), frame);
    // 订阅越权（非冻结事件名）同样拒绝。
    hostWindow.deliver(subscribe("f-1", ["secretEvent"]), frame);
    // 越权指令 configSet 不得进 store。
    hostWindow.deliver(
      commandFrame("f-1", "r-9", {
        kind: "configSet",
        namespace: "x",
        key: "y",
        value: 1,
      }),
      frame,
    );

    expect(warnings.length).toBeGreaterThanOrEqual(3);
    expect(store.sent).toHaveLength(0);
    store.emit("textDelta", { text: "无人订阅" });
    expect(frame.framesOf("warpcode:event")).toHaveLength(0);
  });
});

describe("UiBridgeHost：fan-out 与 pluginEvent 属主隔离", () => {
  it("非 pluginEvent 按订阅广播，pluginEvent 只投本插件信封", () => {
    const { host, hostWindow, store } = makeHarness();
    const frameA = registerFrame(host, "f-a", "plug-a");
    const frameB = registerFrame(host, "f-b", "plug-b");
    hostWindow.deliver(subscribe("f-a", ["textDelta", "pluginEvent"]), frameA);
    hostWindow.deliver(subscribe("f-b", ["textDelta", "pluginEvent"]), frameB);
    hostWindow.deliver(ready("f-a"), frameA);
    hostWindow.deliver(ready("f-b"), frameB);

    // 普通事件两个订阅者都收到。
    store.emit("textDelta", { text: "片" });
    expect(frameA.framesOf("warpcode:event")).toHaveLength(1);
    expect(frameB.framesOf("warpcode:event")).toHaveLength(1);

    // A 的私有信封只进 A：B 收到的 event 帧里不出现 pluginEvent。
    store.emit("pluginEvent", { plugin: "plug-a", kind: "ping", payload: {} });
    const aEvents = frameA.framesOf("warpcode:event");
    const bEvents = frameB.framesOf("warpcode:event");
    expect(aEvents).toHaveLength(2);
    expect(aEvents[1]).toMatchObject({ event: "pluginEvent" });
    expect(bEvents).toHaveLength(1);
    expect(bEvents[0]).toMatchObject({ event: "textDelta" });

    // 未订阅事件不投递。
    store.emit("turnStarted", { turnId: "t-1" });
    expect(frameA.framesOf("warpcode:event")).toHaveLength(2);
  });

  it("握手未完成的 iframe 不参与 fan-out", () => {
    const { host, hostWindow, store } = makeHarness();
    const frame = registerFrame(host, "f-1", "demo-ui");
    hostWindow.deliver(subscribe("f-1", ["textDelta"]), frame);
    store.emit("textDelta", { text: "早到" });
    expect(frame.framesOf("warpcode:event")).toHaveLength(0);
  });
});

describe("UiBridgeHost：指令代发与回程配对", () => {
  it("白名单指令原样进同一 carrier，成功回 ok 回程且按 requestId 配对", async () => {
    const { host, hostWindow, store } = makeHarness();
    const frame = registerFrame(host, "f-1", "demo-ui");
    hostWindow.deliver(ready("f-1"), frame);

    const command = {
      kind: "debugQuery" as const,
      requestId: "q-1",
      query: "assembly" as const,
    };
    hostWindow.deliver(commandFrame("f-1", "bridge-r-1", command), frame);

    // 代发是异步的：等一个微任务让 relayCommand 落盘。
    await Promise.resolve();
    expect(store.sent).toEqual([command]);

    const results = frame.framesOf("warpcode:command-result");
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      type: "warpcode:command-result",
      frameId: "f-1",
      requestId: "bridge-r-1",
      ok: true,
    });
  });

  it("代发失败回归一化错误信封：只有 name/message，不带堆栈", async () => {
    const { host, hostWindow, store } = makeHarness();
    const frame = registerFrame(host, "f-1", "demo-ui");
    hostWindow.deliver(ready("f-1"), frame);

    const failure = new Error("409 RuntimeBusyError");
    failure.name = "RuntimeBusyError";
    store.failure = failure;
    hostWindow.deliver(
      commandFrame("f-1", "bridge-r-2", { kind: "abortTurn" }),
      frame,
    );
    await Promise.resolve();

    const results = frame.framesOf("warpcode:command-result");
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      type: "warpcode:command-result",
      frameId: "f-1",
      requestId: "bridge-r-2",
      ok: false,
      error: { name: "RuntimeBusyError", message: "409 RuntimeBusyError" },
    });
    expect(JSON.stringify(results[0])).not.toContain("stack");
  });
});

describe("UiBridgeHost：登记生命周期", () => {
  it("unregister 后该 source 变未知身份，fan-out 不再投递", () => {
    const { host, hostWindow, store } = makeHarness();
    const frame = registerFrame(host, "f-1", "demo-ui");
    hostWindow.deliver(subscribe("f-1", ["textDelta"]), frame);
    hostWindow.deliver(ready("f-1"), frame);

    host.unregister("f-1");
    hostWindow.deliver(ready("f-1"), frame);
    expect(hostWindow.listening).toBe(true);

    store.emit("textDelta", { text: "摘表后" });
    expect(frame.framesOf("warpcode:event")).toHaveLength(0);
  });

  it("重复 frameId 登记替换旧身份并告警，旧窗口来帧落到未知 source", () => {
    const { host, hostWindow, warnings } = makeHarness();
    const oldWindow = registerFrame(host, "f-1", "demo-ui");
    const newWindow = registerFrame(host, "f-1", "demo-ui");
    expect(warnings.some((message) => message.includes("重复登记"))).toBe(true);

    hostWindow.deliver(ready("f-1"), oldWindow);
    expect(warnings.some((message) => message.includes("未知 source"))).toBe(true);
    expect(oldWindow.sent).toHaveLength(0);

    hostWindow.deliver(ready("f-1"), newWindow);
    expect(newWindow.framesOf("warpcode:hello")).toHaveLength(1);
  });

  it("dispose 摘除 window 监听与全部 store 订阅，之后 register 降级为 warn", () => {
    const { host, hostWindow, store, warnings } = makeHarness();
    // 构造期已为 26 个冻结事件挂订阅。
    expect(store.listenerCount("textDelta")).toBe(1);

    host.dispose();
    expect(hostWindow.listening).toBe(false);
    expect(store.listenerCount("textDelta")).toBe(0);

    host.register("f-z", "demo", new FakeFrameWindow());
    expect(warnings.some((message) => message.includes("已释放"))).toBe(true);
    // dispose 幂等：重复调不抛。
    expect(() => host.dispose()).not.toThrow();
  });
});

/**
 * ClientStore 测试（node 环境）：注假载体，不开真 socket。
 * 验证挂载次序、seq 闸门、_gap 快照重建、指令封装与懒展开的配对逻辑。
 */
import { describe, expect, it, vi } from "vitest";
import { ClientStore, type StoreCarrier } from "../../../../src/entrypoints/web/client/src/lib/store.js";
import type { RuntimeCommand } from "../../../../src/v2/contract/commands.js";
import type {
  ControlFrame,
  CarrierConnectionStatus,
} from "../../../../src/entrypoints/web/client/lib/carrier-http-ws.js";
import type { ProjectionEvents } from "../../../../src/v2/contract/events.js";

/**
 * 假载体：记录全部指令与连接动作，测试手动注入帧/控制帧/状态变化。
 * debugQuery 默认同步回 debugResult（模拟 202 晚于 dispatch 的真实时序）。
 * 注意同步回程会掩盖"WS 未开则回程永不到达"的死锁，传输保真语义见 WsFaithfulCarrier。
 */
class FakeCarrier implements StoreCarrier {
  readonly commands: RuntimeCommand[] = [];
  /** 动作次序日志：mount 次序断言（open 必须先于任何 debugQuery）的唯一证据源。 */
  readonly orderLog: string[] = [];
  private readonly nameHandlers = new Map<string, Set<(payload: never) => void>>();
  private readonly frameHandlers = new Set<(frame: { seq: number; event: string; payload: unknown }) => void>();
  private readonly controlHandlers = new Set<(frame: ControlFrame) => void>();
  private readonly statusHandlers = new Set<(status: CarrierConnectionStatus) => void>();
  failNext = false;
  seq = 0;
  reconnectSinces: number[] = [];
  /** 置 true 后下一次 reconnect reject（模拟 socket 打不开），自动复位。 */
  failReconnectOnce = false;
  /** 置 true 后下一次 open() reject（模拟首连握手失败、server 正在重启），自动复位。 */
  failOpenOnce = false;

  send(command: RuntimeCommand): Promise<void> {
    this.recordCommand(command);
    if (this.failNext) {
      this.failNext = false;
      return Promise.reject(new Error("network down"));
    }
    if (command.kind === "debugQuery") {
      // 同步投递配对结果，模拟服务端 dispatch 后经投影总线广播 debugResult。
      this.emitNamedEvent("debugResult", {
        requestId: command.requestId,
        data: this.snapshotFor(command.query),
      });
    }
    return Promise.resolve();
  }

  /** 记录指令与可读次序名；子类覆写 send 时复用，保证两份假载体的 orderLog 同形。 */
  protected recordCommand(command: RuntimeCommand): void {
    this.commands.push(command);
    this.orderLog.push(
      command.kind === "debugQuery" ? `query:${command.query}` : `send:${command.kind}`,
    );
  }

  /** 按事件名投递一帧载荷；供子类模拟"只经 WS 下行"的真实回程时序。 */
  protected emitNamedEvent(event: string, payload: unknown): void {
    this.nameHandlers.get(event)?.forEach((fn) => fn(payload as never));
  }

  /** 测试可覆盖的快照回程形状。 */
  snapshotFor(query: string): unknown {
    if (query === "messages") {
      return {
        available: true,
        query: "messages",
        turnId: "t-1",
        messages: [
          {
            content: [
              { type: "tool_use", id: "tc-1", name: "bash" },
              { type: "tool_result", toolCallId: "tc-1", content: "hello stdout", isError: false },
            ],
          },
        ],
      };
    }
    if (query === "assembly") {
      return { available: true, query: "assembly", assembly: { generatedAt: 1, plugins: [], meridians: [] } };
    }
    if (query === "turnState") {
      return { available: true, query: "turnState", turn: { state: "idle" } };
    }
    return { available: true, query: "timeline", timelines: [] };
  }

  on<K extends keyof ProjectionEvents>(event: K, handler: (payload: ProjectionEvents[K]) => void): () => void {
    // ProjectionEvents 带 string 索引签名，keyof 含 number，Map 键统一收窄成 string。
    const name = event as string;
    let set = this.nameHandlers.get(name);
    if (!set) {
      set = new Set();
      this.nameHandlers.set(name, set);
    }
    set.add(handler as (payload: never) => void);
    return () => set!.delete(handler as (payload: never) => void);
  }

  onBusinessFrame(handler: (frame: { seq: number; event: string; payload: unknown }) => void): () => void {
    this.frameHandlers.add(handler);
    return () => this.frameHandlers.delete(handler);
  }

  onControlFrame(handler: (frame: ControlFrame) => void): () => void {
    this.controlHandlers.add(handler);
    return () => this.controlHandlers.delete(handler);
  }

  onStatusChange(handler: (status: CarrierConnectionStatus) => void): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  async open(): Promise<void> {
    // 真载体在此建立 socket；假载体只占位，_hello 由测试手动放行。
    this.orderLog.push("open");
    if (this.failOpenOnce) {
      this.failOpenOnce = false;
      throw new Error("WebSocket 连接失败");
    }
  }

  /** 测试触发服务端 _hello 到达（经控制帧通道，store 的跨世代等待据此兑现）。 */
  emitHello(): void {
    const frame: ControlFrame = { event: "_hello", payload: { serverTs: 1, ringSize: 512, workspace: "/w" } };
    this.controlHandlers.forEach((fn) => fn(frame));
  }

  emitFrame(seq: number, event: string, payload: unknown): void {
    this.seq = Math.max(this.seq, seq);
    this.frameHandlers.forEach((fn) => fn({ seq, event, payload }));
  }

  emitControl(frame: ControlFrame): void {
    this.controlHandlers.forEach((fn) => fn(frame));
  }

  emitStatus(status: CarrierConnectionStatus): void {
    this.statusHandlers.forEach((fn) => fn(status));
  }

  async reconnect(since?: number): Promise<void> {
    this.reconnectSinces.push(since ?? -1);
    if (this.failReconnectOnce) {
      this.failReconnectOnce = false;
      throw new Error("ws open failed");
    }
  }

  close(): void {
    this.frameHandlers.clear();
    this.controlHandlers.clear();
    this.statusHandlers.clear();
  }
}

/**
 * 传输保真假体：send 只模拟 HTTP 202 投递，绝不同步喂回程——debugResult 必须等
 * deliverWsReplies() 显式经事件名通道投递，复刻 HttpWsCarrier"配对回程只存在于
 * WS 下行"的物理约束。dogfood 实测的 mount 自死锁在这个假体下必现：
 * 旧次序（先快照后 open）发出查询后没有任何通道能兑现等待者，mount 永久挂起。
 */
class WsFaithfulCarrier extends FakeCarrier {
  private readonly pendingQueries = new Map<string, string>();

  override async send(command: RuntimeCommand): Promise<void> {
    this.recordCommand(command);
    if (command.kind === "debugQuery") {
      this.pendingQueries.set(command.requestId, command.query);
    }
  }

  /**
   * 模拟重连新世代：真载体里 reconnect 拆掉旧 socket 后 connect 出新一代，
   * 状态回 open、协议首帧 _hello 经控制帧通道重新送达。store 的 waitForHello
   * 不绑定世代，这帧就能唤醒仍在等待的 mount。
   */
  override async reconnect(since?: number): Promise<void> {
    this.reconnectSinces.push(since ?? -1);
    this.emitStatus("open");
    this.emitHello();
  }

  /** 模拟服务端经 WS 把配对 debugResult 推下来（连接建立之后才有这条通道）。 */
  deliverWsReplies(): void {
    for (const [requestId, query] of this.pendingQueries) {
      this.emitNamedEvent("debugResult", {
        requestId,
        data: this.snapshotFor(query),
      });
    }
    this.pendingQueries.clear();
  }
}

/**
 * β3 测试专用：把 protected 的按名事件投递开一个测试入口。
 * pluginBuildResult/configResult 没有自动配对逻辑，回程时机由用例自己控制，
 * 才能验证"WS 回程到达前 Promise 保持悬挂"的真实导线语义。
 */
class ControllableCarrier extends FakeCarrier {
  emitNamed(name: string, payload: unknown): void {
    this.emitNamedEvent(name, payload);
  }
}

describe("v2 web client store：挂载与帧闸门", () => {
  it("mount 先 open 等 _hello 再发三连快照（debugResult 只有 WS 回程）", async () => {
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);
    const mountPromise = store.mount();
    // mount 同步执行到首个 await：此刻只能有 open，一条快照查询都不许抢先发出。
    expect(carrier.orderLog).toEqual(["open"]);
    // 手动放行 _hello 模拟协议首帧；hello 兑现后三连查询才允许发出。
    carrier.emitHello();
    await mountPromise;

    expect(carrier.orderLog).toEqual([
      "open",
      "query:assembly",
      "query:turnState",
      "query:timeline",
    ]);
    expect(store.getState().observabilityAvailable).toBe(true);
    expect(store.getState().connection).toBe("connecting");
  });

  it("传输保真假体下 mount 不挂死：WS 回程到达后才兑现快照等待者", async () => {
    const carrier = new WsFaithfulCarrier();
    const store = new ClientStore(carrier);
    const mountPromise = store.mount();
    // hello 之前不得有任何查询——旧次序在这里已把三连发完并开始永久等回程。
    expect(carrier.orderLog).toEqual(["open"]);
    carrier.emitHello();
    await vi.waitFor(() =>
      expect(carrier.commands.filter((command) => command.kind === "debugQuery")).toHaveLength(3),
    );

    // 回程未送达前 mount 仍挂起：等待者确实在等 WS 帧，而非被同步假回程悄悄兑现。
    let settled = false;
    void mountPromise.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    // WS 回程到达 → 三个等待者兑现 → mount 正常完成，次序与普通假体一致。
    carrier.deliverWsReplies();
    await mountPromise;
    expect(settled).toBe(true);
    expect(carrier.orderLog).toEqual([
      "open",
      "query:assembly",
      "query:turnState",
      "query:timeline",
    ]);
  });

  it("首连失败后重连送达 _hello，mount 不随首连死亡（hello 等待跨连接世代）", async () => {
    const carrier = new WsFaithfulCarrier();
    carrier.failOpenOnce = true;
    const store = new ClientStore(carrier);
    const mountPromise = store.mount();
    // 让出微任务让 open rejection 落地：mount 应停在跨世代 hello 等待，而非整体抛死。
    await Promise.resolve();
    await Promise.resolve();
    expect(carrier.orderLog).toEqual(["open"]);

    // 真实路径：socket close → closed → 退避后 carrier.reconnect；
    // 测试直接走 store.reconnect 同一原语，模拟新世代握手成功并下发 _hello。
    await store.reconnect();
    // hello 到达后 mount 才发三连查询；传输保真假体不自动回程，查询先挂起等 WS。
    await vi.waitFor(() =>
      expect(carrier.commands.filter((command) => command.kind === "debugQuery")).toHaveLength(3),
    );

    // WS 回程到达 → mount 正常完成，连接灯为新世代的 open，三连一个不少。
    carrier.deliverWsReplies();
    await mountPromise;
    expect(store.getState().connection).toBe("open");
    expect(carrier.orderLog).toEqual([
      "open",
      "query:assembly",
      "query:turnState",
      "query:timeline",
    ]);
  });

  it("业务帧 seq 闸门丢弃重叠/回放旧帧", () => {
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);
    carrier.emitFrame(10, "turnStarted", { turnId: "t-1" });
    carrier.emitFrame(10, "turnStarted", { turnId: "t-dup" });
    carrier.emitFrame(9, "turnStarted", { turnId: "t-old" });
    const state = store.getState();
    expect(state.lastSeq).toBe(10);
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].turnId).toBe("t-1");
  });

  it("环回放重建完整对话：无本地乐观态时用户帧与助手帧都能复活（刷新失忆修复）", () => {
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);
    // 模拟刷新后首连 since=0 的环回放：一整个 turn 的帧按发射序重放。
    carrier.emitFrame(1, "userMessageStarted", { turnId: "turn-1", text: "总结仓库" });
    carrier.emitFrame(2, "turnStarted", { turnId: "turn-1" });
    carrier.emitFrame(3, "textDelta", { text: "总结如下" });
    carrier.emitFrame(4, "turnComplete", { turnId: "turn-1", reason: "normal" });

    const messages = store.getState().messages;
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(messages[0]).toMatchObject({ turnId: "turn-1", text: "总结仓库", status: "done" });
    expect(messages[1]).toMatchObject({
      turnId: "turn-1",
      status: "done",
      blocks: [{ kind: "text", text: "总结如下" }],
    });
  });

  it("实时发送后帧到达：乐观气泡被认领，画面始终只有一条用户消息", async () => {
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);
    await store.sendUserMessage("跑一下测试");
    expect(store.getState().messages).toHaveLength(1);

    // 服务端回声帧（经 WS 实时到达，与环回放同一个折叠入口）。
    carrier.emitFrame(1, "userMessageStarted", { turnId: "turn-1", text: "跑一下测试" });
    carrier.emitFrame(2, "turnStarted", { turnId: "turn-1" });

    const messages = store.getState().messages;
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ role: "user", turnId: "turn-1", status: "done" });
    expect(messages[1]).toMatchObject({ role: "assistant", turnId: "turn-1" });
  });

  it("控制帧 _hello 落可用性，状态变化落连接灯", () => {
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);
    carrier.emitStatus("open");
    expect(store.getState().connection).toBe("open");
    carrier.emitControl({
      event: "_hello",
      payload: { serverTs: 1, ringSize: null, workspace: "/w" },
    });
    expect(store.getState().observabilityAvailable).toBe(false);
  });

  it("_gap 触发快照三连重建并复位红态", async () => {
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);
    carrier.emitControl({ event: "_gap", payload: { missed: true } });
    expect(store.getState().gapPending).toBe(true);
    // rebuildAfterGap 是多跳 promise 链（allSettled + then 配对），轮询等复位。
    await vi.waitFor(() => expect(store.getState().gapPending).toBe(false));
    const gapQueries = carrier.commands.filter((command) => command.kind === "debugQuery");
    expect(gapQueries).toHaveLength(3);
  });
});

describe("v2 web client store：指令封装", () => {
  it("sendUserMessage 先乐观插气泡再发指令，失败折进 transportError", async () => {
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);
    await store.sendUserMessage("  你好  ");
    expect(store.getState().messages[0]).toMatchObject({ role: "user", text: "你好" });
    expect(carrier.commands.at(-1)).toMatchObject({ kind: "sendUserMessage", text: "你好" });

    carrier.failNext = true;
    await store.sendUserMessage("再发一条");
    expect(store.getState().transportError).toBe("network down");
  });

  it("respondPermission 本地先撤卡再发应答", async () => {
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);
    carrier.emitFrame(1, "permissionRequested", { requestId: "p-1", kind: "plugin_trust", plugin: "x" });
    expect(store.getState().permissions).toHaveLength(1);
    await store.respondPermission("p-1", "allow-once");
    expect(store.getState().permissions).toHaveLength(0);
    expect(carrier.commands.at(-1)).toMatchObject({
      kind: "respondPermission",
      requestId: "p-1",
      response: "allow-once",
    });
  });

  it("abortTurn 与 reloadPlugin 走同一指令通道", async () => {
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);
    await store.abortTurn();
    expect(carrier.commands.at(-1)).toMatchObject({ kind: "abortTurn" });
    await store.reloadPlugin("observability");
    expect(carrier.commands.at(-1)).toMatchObject({ kind: "pluginsReload", name: "observability" });
  });

  it("expandTool 按 toolCallId 从 messages 快照找 tool_result 回填", async () => {
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);
    carrier.emitFrame(1, "turnStarted", { turnId: "t-1" });
    carrier.emitFrame(2, "toolCallStarted", { toolCallId: "tc-1", name: "bash" });
    await store.expandTool("tc-1", "t-1");
    const message = store.getState().messages[0];
    if (message.role !== "assistant" || message.blocks[0].kind !== "tool") {
      throw new Error("预期 assistant 消息的首个块为 tool");
    }
    expect(message.blocks[0].call.detail).toMatchObject({
      type: "tool_result",
      content: "hello stdout",
    });
  });

  it("expandTool 找不到块时 detail 给 null", async () => {
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);
    carrier.emitFrame(1, "turnStarted", { turnId: "t-1" });
    carrier.emitFrame(2, "toolCallStarted", { toolCallId: "tc-2", name: "bash" });
    await store.expandTool("tc-2", "t-1");
    const message = store.getState().messages[0];
    if (message.role !== "assistant" || message.blocks[0].kind !== "tool") {
      throw new Error("预期 assistant 消息的首个块为 tool");
    }
    expect(message.blocks[0].call.detail).toBeNull();
  });

  it("reconnect 按当前水位续流，dispose 后订阅全部清理", async () => {
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);
    carrier.emitFrame(7, "logEntry", {});
    await store.reconnect();
    expect(carrier.reconnectSinces).toEqual([7]);
    store.dispose();
    carrier.emitFrame(8, "logEntry", {});
    expect(store.getState().lastSeq).toBe(7);
  });
});

describe("v2 web client store：β3 构建/装配/配置指令封装", () => {
  it("buildPlugin 发 pluginsBuild 并按 requestId 等配对回程，ok:false 也 resolve", async () => {
    const carrier = new ControllableCarrier();
    const store = new ClientStore(carrier);

    const pending = store.buildPlugin("demo");
    const command = carrier.commands.at(-1) as RuntimeCommand & { requestId: string };
    expect(command).toMatchObject({ kind: "pluginsBuild", name: "demo" });

    // 回程只走 WS 下行：未投递前承诺保持悬挂，同步假回程掩盖不住这个时序。
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    const failedPayload = {
      requestId: command.requestId,
      name: "demo",
      ok: false,
      diagnostics: [{ file: "index.ts", line: 1, column: 1, text: "语法错", target: "host" }],
      targets: ["host"],
    };
    // 真实载体里一条 WS 消息同时 fan-out 到 name 通道（唤醒等待者）与 frame 通道
    //（seq 闸门 + reducer 折叠）；假载体两通道分立，测试各投一次复刻该事实。
    carrier.emitNamed("pluginBuildResult", failedPayload);
    carrier.emitFrame(1, "pluginBuildResult", failedPayload);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].text).toBe("语法错");
    // frame 通道把同一帧折叠进 reducer 表，构建面板（M3 后续）直接读这里。
    expect(store.getState().buildResults.demo?.requestId).toBe(command.requestId);
  });

  it("buildPlugin 传输失败时 reject 并摘除等待者，后续构建可正常配对", async () => {
    const carrier = new ControllableCarrier();
    const store = new ClientStore(carrier);
    carrier.failNext = true;
    await expect(store.buildPlugin("demo")).rejects.toThrow("network down");

    const second = store.buildPlugin("demo");
    const command = carrier.commands.at(-1) as RuntimeCommand & { requestId: string };
    carrier.emitNamed("pluginBuildResult", {
      requestId: command.requestId,
      name: "demo",
      ok: true,
      diagnostics: [],
      targets: ["host"],
      bundleBytes: { host: 42 },
    });
    await expect(second).resolves.toMatchObject({ ok: true, bundleBytes: { host: 42 } });
  });

  it("configNamespaces 与 getConfig 共用 configResult 通道，双键等待不互吞", async () => {
    const carrier = new ControllableCarrier();
    const store = new ClientStore(carrier);

    const namespacesPromise = store.configNamespaces();
    const valuesPromise = store.getConfig("observability");
    const nsCommand = carrier.commands.find((c) => c.kind === "configNamespaces") as RuntimeCommand & {
      requestId: string;
    };
    const getCommand = carrier.commands.find((c) => c.kind === "configGet") as RuntimeCommand & {
      requestId: string;
    };

    // 两个等待者各自挂在 `${event}:${requestId}` 双键上，交叉投递也只唤醒自己的。
    carrier.emitNamed("configResult", {
      requestId: getCommand.requestId,
      values: { ringSize: 50 },
    });
    carrier.emitNamed("configResult", {
      requestId: nsCommand.requestId,
      values: {},
      namespaces: ["observability", "pluginLoader"],
    });

    expect(await namespacesPromise).toEqual(["observability", "pluginLoader"]);
    expect(await valuesPromise).toEqual({ ringSize: 50 });
  });

  it("mountPlugin/unmountPlugin 发生命周期写指令，传输失败折进 transportError", async () => {
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);

    await store.mountPlugin("demo");
    expect(carrier.commands.at(-1)).toMatchObject({ kind: "pluginsMount", name: "demo" });
    await store.unmountPlugin("demo");
    expect(carrier.commands.at(-1)).toMatchObject({ kind: "pluginsUnmount", name: "demo" });

    carrier.failNext = true;
    await store.mountPlugin("demo");
    expect(store.getState().transportError).toBe("network down");
  });

  it("setConfig 发无应答 configSet 写指令，传输失败折进 transportError", async () => {
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);

    await store.setConfig("observability", "ringSize", 256);
    expect(carrier.commands.at(-1)).toMatchObject({
      kind: "configSet",
      namespace: "observability",
      key: "ringSize",
      value: 256,
    });

    carrier.failNext = true;
    await store.setConfig("observability", "verbose", true);
    expect(store.getState().transportError).toBe("network down");
  });

  it("dispose 清理配对等待者，迟到回程不再兑现也不抛错", async () => {
    const carrier = new ControllableCarrier();
    const store = new ClientStore(carrier);
    let settled = false;
    const pending = store.buildPlugin("demo");
    void pending.then(() => {
      settled = true;
    });
    const command = carrier.commands.at(-1) as RuntimeCommand & { requestId: string };
    store.dispose();
    // dispose 已摘除载体订阅：发射是安全 no-op，等待承诺保持悬挂而非误兑现。
    expect(() =>
      carrier.emitNamed("pluginBuildResult", {
        requestId: command.requestId,
        name: "demo",
        ok: true,
        diagnostics: [],
        targets: [],
      }),
    ).not.toThrow();
    await Promise.resolve();
    expect(settled).toBe(false);
  });
});

describe("v2 web client store：断线自动重连（M4）", () => {
  it("closed 后按退避自动重连并带水位 since，open 后计数归零", async () => {
    vi.useFakeTimers();
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);
    try {
      carrier.emitFrame(11, "logEntry", {});
      carrier.emitStatus("closed");
      expect(store.getState().connection).toBe("closed");

      // 首轮 250ms±20%：推进 300ms 必触发，since 取当前水位 11。
      await vi.advanceTimersByTimeAsync(300);
      expect(carrier.reconnectSinces).toEqual([11]);

      // 仍未恢复（再报 closed）→ 第二轮退避（500ms 档，600ms 内必触发）。
      carrier.emitStatus("closed");
      await vi.advanceTimersByTimeAsync(600);
      expect(carrier.reconnectSinces).toEqual([11, 11]);

      // open 复位计数：再断线时回到首轮延迟档（300ms 内触发而非 1s 档）。
      carrier.emitStatus("open");
      carrier.emitStatus("closed");
      await vi.advanceTimersByTimeAsync(300);
      expect(carrier.reconnectSinces).toHaveLength(3);
    } finally {
      vi.useRealTimers();
      store.dispose();
    }
  });

  it("reconnect rejection 兜底续排，不吞错也不产生重入定时器", async () => {
    vi.useFakeTimers();
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);
    try {
      carrier.failReconnectOnce = true;
      carrier.emitStatus("closed");
      await vi.advanceTimersByTimeAsync(300);
      // store 显式传水位 0（不是 undefined），假载体不再做 ?? -1 替换。
      expect(carrier.reconnectSinces).toEqual([0]);
      // rejection 走 catch 兜底：第二轮已排队（attempt=1 的 500ms 档）。
      await vi.advanceTimersByTimeAsync(600);
      expect(carrier.reconnectSinces).toEqual([0, 0]);
    } finally {
      vi.useRealTimers();
      store.dispose();
    }
  });

  it("dispose 取消挂起的重连定时器，之后不再发 reconnect", async () => {
    vi.useFakeTimers();
    const carrier = new FakeCarrier();
    const store = new ClientStore(carrier);
    try {
      carrier.emitStatus("closed");
      store.dispose();
      await vi.advanceTimersByTimeAsync(2000);
      expect(carrier.reconnectSinces).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("v2 web client store：视图本地动作", () => {
  it("setView/setTailPaused 经 dispatch 折叠", () => {
    const store = new ClientStore(new FakeCarrier());
    store.setView({ drawer: "timeline" });
    expect(store.getState().view.drawer).toBe("timeline");
    store.setTailPaused(true);
    expect(store.getState().tailPaused).toBe(true);
    store.clearTransportError();
    expect(store.getState().transportError).toBeUndefined();
  });

  it("subscribe 返回的 disposer 幂等，listener 不再被通知", () => {
    const store = new ClientStore(new FakeCarrier());
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.setTailPaused(true);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    unsubscribe();
    store.setTailPaused(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

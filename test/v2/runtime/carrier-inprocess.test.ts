/**
 * InProcessCarrier 单测：指令原样路由（含 rejection 透传）、事件订阅与退订、
 * requestId 配对回路、多指令路由顺序留痕。
 */
import { describe, expect, it, vi } from "vitest";
import { TypedEventBus } from "../../../src/v2/kernel/index.js";
import type {
  ProjectionBus,
  ProjectionEvents,
} from "../../../src/v2/contract/events.js";
import type { RuntimeCommand } from "../../../src/v2/contract/commands.js";
import {
  InProcessCarrier,
  type CommandDispatcher,
} from "../../../src/v2/runtime/carrier-inprocess.js";

function makeCarrier(dispatch: CommandDispatcher): {
  bus: ProjectionBus;
  carrier: InProcessCarrier;
} {
  const bus = new TypedEventBus<ProjectionEvents>();
  return { bus, carrier: new InProcessCarrier(dispatch, bus) };
}

describe("v2 InProcessCarrier 传输中立契约", () => {
  it("send：指令原样交给 dispatcher，carrier 不做变形", async () => {
    const dispatch = vi.fn(async () => {});
    const { carrier } = makeCarrier(dispatch);
    const command: RuntimeCommand = { kind: "abortTurn" };

    await carrier.send(command);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(command);
  });

  it("send：dispatcher 的 rejection 原样透传，carrier 不吞不转", async () => {
    const failure = new Error("turn 互斥拒绝");
    const dispatch = vi.fn(async () => {
      throw failure;
    });
    const { carrier } = makeCarrier(dispatch);

    await expect(carrier.send({ kind: "sendUserMessage", text: "插队" })).rejects.toBe(failure);
  });

  it("on：投影事件按载荷原样投递，Disposer 退订后不再收到", () => {
    const { bus, carrier } = makeCarrier(vi.fn(async () => {}));
    const received: string[] = [];
    const off = carrier.on("textDelta", (payload) => received.push(payload.text));

    bus.emit("textDelta", { text: "第一句" });
    bus.emit("textDelta", { text: "第二句" });
    off();
    bus.emit("textDelta", { text: "退订后" });

    expect(received).toEqual(["第一句", "第二句"]);
  });

  it("requestId 配对：dispatcher 经总线发应答事件，订阅方按同一 id 收讫", async () => {
    // 模拟组合根路由：收到 pluginsList 指令后在总线发 pluginList 应答。
    const { bus, carrier } = makeCarrier(async (command) => {
      if (command.kind === "pluginsList") {
        bus.emit("pluginList", { requestId: command.requestId, plugins: [] });
      }
    });
    const answers: Array<{ requestId: string; plugins: unknown[] }> = [];
    carrier.on("pluginList", (payload) => answers.push(payload));

    await carrier.send({ kind: "pluginsList", requestId: "req-7" });
    expect(answers).toEqual([{ requestId: "req-7", plugins: [] }]);
  });

  it("路由 spy：多条指令按调用序留痕，判别联合各成员都可透传", async () => {
    const seen: RuntimeCommand[] = [];
    const { carrier } = makeCarrier(async (command) => {
      seen.push(command);
    });

    const commands: RuntimeCommand[] = [
      { kind: "sendUserMessage", text: "你好" },
      { kind: "respondPermission", requestId: "perm-1", response: "allow-always" },
      { kind: "pluginsReload", name: "marker-plugin" },
      { kind: "configGet", requestId: "req-2", namespace: "llm" },
      { kind: "configSet", namespace: "llm", key: "model", value: "model-x" },
      { kind: "abortTurn" },
    ];
    for (const command of commands) {
      await carrier.send(command);
    }
    expect(seen).toEqual(commands);
  });
});

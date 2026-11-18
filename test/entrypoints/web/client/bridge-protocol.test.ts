/**
 * 窄桥协议纯函数测（β3 M4，spec §7.4）：白名单、frameId/source 双校验、
 * 协议号、属主隔离与畸形不抛。零 DOM、零 carrier，node 环境裸跑。
 */
import { describe, expect, it } from "vitest";
import {
  ALLOWED_BRIDGE_COMMANDS,
  BRIDGE_PROTOCOL_VERSION,
  buildCommandResultFrame,
  buildHelloFrame,
  filterEnvelopeForOwner,
  isAllowedBridgeCommand,
  isSubsetOfFrozenEvents,
  isSupportedProtocolVersion,
  validateInboundFrame,
  validateOutboundFrame,
} from "../../../../src/entrypoints/web/client/src/lib/bridge-protocol.js";
import { CLIENT_EVENT_NAMES } from "../../../../src/entrypoints/web/client/src/lib/contract.js";

/** 每测新建一对假 Window 身份：同一引用才合法，不同对象即冒名。 */
function makeWindows() {
  return { iframeWindow: { id: "iframe" } as unknown, parentWindow: { id: "parent" } as unknown };
}

describe("bridge-protocol：订阅白名单 isSubsetOfFrozenEvents", () => {
  it("冻结事件名的子集（含空集与全量）放行，陌生名/非字符串/非数组拒绝", () => {
    expect(isSubsetOfFrozenEvents(["textDelta", "turnStarted"])).toBe(true);
    expect(isSubsetOfFrozenEvents([])).toBe(true);
    expect(isSubsetOfFrozenEvents([...CLIENT_EVENT_NAMES])).toBe(true);

    expect(isSubsetOfFrozenEvents(["textDelta", "notAnEvent"])).toBe(false);
    expect(isSubsetOfFrozenEvents(["textDelta", 42])).toBe(false);
    expect(isSubsetOfFrozenEvents("textDelta")).toBe(false);
    expect(isSubsetOfFrozenEvents(null)).toBe(false);
    expect(isSubsetOfFrozenEvents({})).toBe(false);
  });
});

describe("bridge-protocol：指令白名单 isAllowedBridgeCommand", () => {
  it("冻结七成员全部放行", () => {
    for (const kind of ALLOWED_BRIDGE_COMMANDS) {
      expect(isAllowedBridgeCommand({ kind })).toBe(true);
    }
    expect(ALLOWED_BRIDGE_COMMANDS).toHaveLength(7);
  });

  it("写指令与非白名单查询显式拒绝（含 configSet 与全部 plugins 写动词）", () => {
    for (const kind of [
      "configSet",
      "configNamespaces",
      "pluginsMount",
      "pluginsUnmount",
      "pluginsReload",
      "pluginsBuild",
    ]) {
      expect(isAllowedBridgeCommand({ kind })).toBe(false);
    }
  });

  it("畸形输入一律 false 不抛", () => {
    expect(isAllowedBridgeCommand(null)).toBe(false);
    expect(isAllowedBridgeCommand("debugQuery")).toBe(false);
    expect(isAllowedBridgeCommand(["debugQuery"])).toBe(false);
    expect(isAllowedBridgeCommand({})).toBe(false);
    expect(isAllowedBridgeCommand({ kind: 123 })).toBe(false);
    // 原型为 null 的对象也不能让成员访问炸出异常。
    expect(isAllowedBridgeCommand(Object.create(null))).toBe(false);
  });
});

describe("bridge-protocol：外发帧校验 validateInboundFrame（frameId + source 双校验）", () => {
  it("ready 帧身份全对才放行", () => {
    const { iframeWindow } = makeWindows();
    const context = { frameId: "f-1", source: iframeWindow, expectedSource: iframeWindow };
    expect(validateInboundFrame({ type: "warpcode:ready", frameId: "f-1" }, context)).toBe(true);

    // frameId 不符 / 为空串。
    expect(
      validateInboundFrame({ type: "warpcode:ready", frameId: "other" }, context),
    ).toBe(false);
    expect(
      validateInboundFrame(
        { type: "warpcode:ready", frameId: "" },
        { frameId: "", source: iframeWindow, expectedSource: iframeWindow },
      ),
    ).toBe(false);

    // source 不是登记的 contentWindow（冒名帧）。
    const { parentWindow } = makeWindows();
    expect(
      validateInboundFrame(
        { type: "warpcode:ready", frameId: "f-1" },
        { frameId: "f-1", source: parentWindow, expectedSource: iframeWindow },
      ),
    ).toBe(false);
    expect(
      validateInboundFrame(
        { type: "warpcode:ready", frameId: "f-1" },
        { frameId: "f-1", source: null, expectedSource: iframeWindow },
      ),
    ).toBe(false);
  });

  it("subscribe 帧过冻结事件子集校验", () => {
    const { iframeWindow } = makeWindows();
    const context = { frameId: "f-1", source: iframeWindow, expectedSource: iframeWindow };
    expect(
      validateInboundFrame(
        { type: "warpcode:subscribe", frameId: "f-1", events: ["textDelta"] },
        context,
      ),
    ).toBe(true);
    expect(
      validateInboundFrame(
        { type: "warpcode:subscribe", frameId: "f-1", events: ["secretEvent"] },
        context,
      ),
    ).toBe(false);
    expect(
      validateInboundFrame(
        { type: "warpcode:subscribe", frameId: "f-1" },
        context,
      ),
    ).toBe(false);
  });

  it("command 帧过白名单与 requestId 校验，越权指令拒绝", () => {
    const { iframeWindow } = makeWindows();
    const context = { frameId: "f-1", source: iframeWindow, expectedSource: iframeWindow };
    expect(
      validateInboundFrame(
        {
          type: "warpcode:command",
          frameId: "f-1",
          requestId: "r-1",
          command: { kind: "debugQuery", requestId: "q-1", query: "assembly" },
        },
        context,
      ),
    ).toBe(true);
    expect(
      validateInboundFrame(
        {
          type: "warpcode:command",
          frameId: "f-1",
          requestId: "r-1",
          command: { kind: "configSet", namespace: "x", key: "y", value: 1 },
        },
        context,
      ),
    ).toBe(false);
    expect(
      validateInboundFrame(
        { type: "warpcode:command", frameId: "f-1", requestId: "", command: { kind: "abortTurn" } },
        context,
      ),
    ).toBe(false);
  });

  it("未知 type 与任何畸形输入返 false 不抛", () => {
    const { iframeWindow } = makeWindows();
    const context = { frameId: "f-1", source: iframeWindow, expectedSource: iframeWindow };
    expect(validateInboundFrame({ type: "warpcode:nope", frameId: "f-1" }, context)).toBe(false);
    expect(validateInboundFrame(null, context)).toBe(false);
    expect(validateInboundFrame("frame", context)).toBe(false);
    expect(validateInboundFrame([], context)).toBe(false);
    expect(validateInboundFrame(Object.create(null), context)).toBe(false);
  });
});

describe("bridge-protocol：宿主发出帧 validateOutboundFrame 与协议号", () => {
  it("协议号只认冻结的 v1", () => {
    expect(isSupportedProtocolVersion(BRIDGE_PROTOCOL_VERSION)).toBe(true);
    expect(isSupportedProtocolVersion(1)).toBe(true);
    expect(isSupportedProtocolVersion(2)).toBe(false);
    expect(isSupportedProtocolVersion("1")).toBe(false);
  });

  it("hello 帧校验协议号/插件名/纯字符串令牌", () => {
    const hello = buildHelloFrame("f-1", "demo", { "--w-text": "#eee" });
    expect(validateOutboundFrame(hello, "f-1")).toBe(true);

    expect(
      validateOutboundFrame(
        { type: "warpcode:hello", protocol: 2, frameId: "f-1", plugin: "demo", tokens: {} },
        "f-1",
      ),
    ).toBe(false);
    expect(
      validateOutboundFrame(
        { type: "warpcode:hello", protocol: 1, frameId: "f-1", plugin: "demo", tokens: { bad: 1 } },
        "f-1",
      ),
    ).toBe(false);
    expect(validateOutboundFrame(hello, "other")).toBe(false);
  });

  it("event/command-result 帧形状与构造器往返一致", () => {
    expect(
      validateOutboundFrame({ type: "warpcode:event", frameId: "f-1", event: "textDelta", payload: {} }, "f-1"),
    ).toBe(true);
    const ok = buildCommandResultFrame("f-1", "r-1", { ok: true });
    const fail = buildCommandResultFrame("f-1", "r-1", {
      ok: false,
      error: { name: "Error", message: "拒绝" },
    });
    expect(validateOutboundFrame(ok, "f-1")).toBe(true);
    expect(validateOutboundFrame(fail, "f-1")).toBe(true);
    expect(
      validateOutboundFrame(
        { type: "warpcode:command-result", frameId: "f-1", requestId: "r-1", ok: false, error: { name: "x" } },
        "f-1",
      ),
    ).toBe(false);
  });
});

describe("bridge-protocol：pluginEvent 属主隔离", () => {
  it("非 pluginEvent 帧不受属主约束，pluginEvent 只放行本插件信封", () => {
    // 非目标事件即使载荷畸形也不经过属主过滤。
    expect(filterEnvelopeForOwner("demo", "textDelta", null)).toBe(true);
    expect(
      filterEnvelopeForOwner("demo", "pluginEvent", { plugin: "demo", kind: "ping", payload: {} }),
    ).toBe(true);
    expect(
      filterEnvelopeForOwner("demo", "pluginEvent", { plugin: "other", kind: "ping", payload: {} }),
    ).toBe(false);
    // 缺 kind 的坏信封不放行。
    expect(filterEnvelopeForOwner("demo", "pluginEvent", { plugin: "demo" })).toBe(false);
    expect(filterEnvelopeForOwner("demo", "pluginEvent", null)).toBe(false);
    expect(filterEnvelopeForOwner("demo", "pluginEvent", "x")).toBe(false);
  });
});

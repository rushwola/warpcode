/**
 * 客户端导线副本对齐测试（β3 M0）。
 *
 * 边界规则五 b 不允许 client 半值导入服务端的 PROJECTION_EVENT_NAMES，
 * CLIENT_EVENT_NAMES 只是一份 satisfies 锁定的手抄副本——编译期能挡住"写错的名字"，
 * 挡不住"漏抄新事件"。本文件用硬编码 26 名快照在运行时钉死副本与真身同序同量：
 * 服务端 projection-catalog.test.ts 守住真身名单，本文件守住跨边界副本，
 * 两份快照同时红盘才可能被忽视。β4 起桥协议的订阅白名单是这份副本的第一个消费者。
 */
import { describe, expect, it } from "vitest";
import { CLIENT_EVENT_NAMES } from "../../../../src/entrypoints/web/client/src/lib/contract.js";

/** 29 名期望快照：与 contract/events.ts 的 PROJECTION_EVENT_NAMES 逐字逐序对齐。 */
const EXPECTED_CLIENT_EVENT_NAMES = [
  "userMessageStarted",
  "turnStarted",
  "textDelta",
  "usage",
  "turnComplete",
  "turnAborted",
  "turnError",
  "statusChanged",
  "toolCallStarted",
  "toolCallFinished",
  "permissionRequested",
  "pluginLoaded",
  "pluginUnloaded",
  "pluginLoadError",
  "pluginTrustDenied",
  "pluginList",
  "pluginBuildResult",
  "configChanged",
  "configResult",
  "materialsResult",
  "assemblySaved",
  "templateListResult",
  "segmentEnter",
  "segmentLeave",
  "meridianRun",
  "turnTimeline",
  "logEntry",
  "pluginEvent",
  "debugResult",
] as const;

describe("v2 web client 导线事件副本", () => {
  it("CLIENT_EVENT_NAMES 定稿为 29 个、无重复、与期望快照逐字逐序相等", () => {
    expect(CLIENT_EVENT_NAMES).toHaveLength(29);
    expect(new Set(CLIENT_EVENT_NAMES).size).toBe(CLIENT_EVENT_NAMES.length);
    expect([...CLIENT_EVENT_NAMES]).toEqual([...EXPECTED_CLIENT_EVENT_NAMES]);
  });

  it("β3 新增的 pluginBuildResult 位于装配段（pluginList 之后、configChanged 之前）", () => {
    const names = [...CLIENT_EVENT_NAMES];
    expect(names.indexOf("pluginBuildResult")).toBeGreaterThan(names.indexOf("pluginList"));
    expect(names.indexOf("pluginBuildResult")).toBeLessThan(names.indexOf("configChanged"));
  });

  it("β4 新增的三个装配事件位于配置段之后、观控段之前且顺序正确", () => {
    const names = [...CLIENT_EVENT_NAMES];
    expect(names.indexOf("materialsResult")).toBeGreaterThan(names.indexOf("configResult"));
    expect(names.indexOf("assemblySaved")).toBeGreaterThan(names.indexOf("materialsResult"));
    expect(names.indexOf("templateListResult")).toBeGreaterThan(names.indexOf("assemblySaved"));
    expect(names.indexOf("templateListResult")).toBeLessThan(names.indexOf("segmentEnter"));
  });
});

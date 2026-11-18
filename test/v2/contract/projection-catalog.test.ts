/**
 * β2 投影事件目录冻结测试。
 *
 * 这张表是跨进程导线协议（in-process / HTTP+WS 两载体共用），事件名一旦发布就不许
 * 改名或删除——重命名的迁移收益小，却会让旧客户端、旧 dogfood 记录集体失配。
 * 本文件用快照式断言把全量名单钉死：
 * - 与 EXPECTED_ALL_NAMES 逐字、逐序相等，改名/删名/乱序都会红盘；
 * - α2/α3 的 17 个旧名单独成组，锁住"只增不改"的冻结语义；
 * - 常量与接口的合法性由 events.ts 内 satisfies 在编译期保证（常量 ⊆ 接口键）。
 * 注：不能用 `keyof ProjectionEvents extends ...` 做反向穷尽检查——接口继承
 * Record<string, unknown> 带索引签名，keyof 会混入 string 使条件类型恒假。
 */
import { describe, expect, it } from "vitest";
import { PROJECTION_EVENT_NAMES } from "../../../src/v2/contract/events.js";
import type { RuntimeCommand } from "../../../src/v2/contract/commands.js";

/** α2/α3 既有 17 事件：β2 冻结语义的独立基线，逐字列出而非从常量派生。 */
const LEGACY_NAMES = [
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
  "configChanged",
  "configResult",
] as const;

/** β2 新增 7 个观控事件。 */
const BETA2_NAMES = [
  "segmentEnter",
  "segmentLeave",
  "meridianRun",
  "turnTimeline",
  "logEntry",
  "pluginEvent",
  "debugResult",
] as const;

/**
 * β2 dogfood 增补（第 25 个）：用户文本投影。位置刻意在常量之首——
 * 发射点保证它先于 turnStarted，名单顺序与发射时序对齐。
 */
const DOGFOOD_NAMES = ["userMessageStarted"] as const;

/**
 * β3 浏览器编程增补（第 26 个）：只构建不装载的检查回程。
 * 它在服务端名单里位于装配段中段（pluginList 之后、configChanged 之前），
 * 不是尾部追加——因此下方全量快照自 β3 起改为显式列名，不再由分组拼接派生。
 */
const BETA3_NAMES = ["pluginBuildResult"] as const;

/** β4 装配工作台增补：素材回程、画布保存广播、模板列表（第 27/28/29 个）。 */
const BETA4_NAMES = ["materialsResult", "assemblySaved", "templateListResult"] as const;

/**
 * 全量期望名单（顺序即 events.ts 常量顺序，逐字快照）。
 * 与 LEGACY_NAMES/BETA2_NAMES/DOGFOOD_NAMES/BETA3_NAMES 内容有意重复：
 * 分组常量承担"只增不改"的基线断言，本数组承担逐字逐序的全量快照断言。
 */
const EXPECTED_ALL_NAMES = [
  // dogfood 增补（名单之首，发射序先于 turnStarted）
  "userMessageStarted",
  // α2/α3 基线 17 名（与 LEGACY_NAMES 同序）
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
  // β3 插入装配段中段
  "pluginBuildResult",
  "configChanged",
  "configResult",
  // β4 素材查询回程、画布保存广播、模板列表
  "materialsResult",
  "assemblySaved",
  "templateListResult",
  // β2 观控 7 名
  "segmentEnter",
  "segmentLeave",
  "meridianRun",
  "turnTimeline",
  "logEntry",
  "pluginEvent",
  "debugResult",
] as const;

describe("v2 投影事件目录冻结", () => {
  it("目录定稿为 29 个事件、无重复、与期望名单逐字逐序相等", () => {
    expect(PROJECTION_EVENT_NAMES).toHaveLength(29);
    expect(new Set(PROJECTION_EVENT_NAMES).size).toBe(PROJECTION_EVENT_NAMES.length);
    expect([...PROJECTION_EVENT_NAMES]).toEqual([...EXPECTED_ALL_NAMES]);
  });

  it("α2/α3 的 17 个旧名全部在列（冻结语义：只增不改）", () => {
    expect(LEGACY_NAMES).toHaveLength(17);
    for (const name of LEGACY_NAMES) {
      expect(PROJECTION_EVENT_NAMES).toContain(name);
    }
  });

  it("β2 新增的 7 个观控事件全部在列", () => {
    expect(BETA2_NAMES).toHaveLength(7);
    for (const name of BETA2_NAMES) {
      expect(PROJECTION_EVENT_NAMES).toContain(name);
    }
  });

  it("dogfood 增补的 userMessageStarted 在列且排在 turnStarted 之前（发射序即对话序）", () => {
    const name = DOGFOOD_NAMES[0];
    expect(PROJECTION_EVENT_NAMES).toContain(name);
    expect(PROJECTION_EVENT_NAMES.indexOf(name)).toBeLessThan(
      PROJECTION_EVENT_NAMES.indexOf("turnStarted"),
    );
  });

  it("β3 新增的 pluginBuildResult 在列且位于装配段（pluginList 之后、configChanged 之前）", () => {
    expect(BETA3_NAMES).toHaveLength(1);
    expect(PROJECTION_EVENT_NAMES).toContain("pluginBuildResult");
    expect(PROJECTION_EVENT_NAMES.indexOf("pluginBuildResult")).toBeGreaterThan(
      PROJECTION_EVENT_NAMES.indexOf("pluginList"),
    );
    expect(PROJECTION_EVENT_NAMES.indexOf("pluginBuildResult")).toBeLessThan(
      PROJECTION_EVENT_NAMES.indexOf("configChanged"),
    );
  });
});

describe("v2 指令联合目录", () => {
  it("RuntimeCommand 的 kind 全量名单稳定（β4 扩到 19 个，新增需显式更新本断言）", () => {
    // 与事件目录同构的防漂移基线：kind 是 HTTP 路由白名单的判别键，
    // 拼写错误会让指令在 dispatcher 静默落空，必须有编译期外的第二道锁。
    // 顺序与 commands.ts 判别联合的声明顺序逐字对齐。
    const commandKinds = [
      "sendUserMessage",
      "abortTurn",
      "respondPermission",
      "pluginsList",
      "pluginsReload",
      // β3 浏览器编程新增四成员
      "pluginsMount",
      "pluginsUnmount",
      "pluginsBuild",
      // β4.0 创作/编排分离新增两成员
      "pluginsJoin",
      "pluginsLeave",
      // β4 素材查询、画布保存、模板两条
      "materialsQuery",
      "assemblySave",
      "assemblyTemplateList",
      "assemblyTemplateApply",
      "configNamespaces",
      "configGet",
      "configSet",
      "debugQuery",
      "eventsReplay",
    ] as const satisfies readonly RuntimeCommand["kind"][];

    expect(commandKinds).toHaveLength(19);
    expect(new Set(commandKinds).size).toBe(commandKinds.length);
  });
});

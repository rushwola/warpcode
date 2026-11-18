/**
 * reload 语义：旧针注销/新针挂载、脏腑延迟 dispose（α1 turn 安全热替换兜底）、
 * 在飞快照读旧版、同名 reload 串行链。
 */
import { describe, expect, it, vi } from "vitest";
import { utimesSync } from "node:fs";
import {
  centralStubPlugin,
  collectLoaderEvents,
  isSettled,
  makeLoaderHarness,
  reloadPluginFiles,
  type LoaderHarness,
} from "../support/loader-harness.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";

/** 往脚本化权限网关的应答队列追加一个响应（队列字段是私有的，测试经类型断言访问）。 */
function enqueue(harness: LoaderHarness, response: "allow-always" | "allow-once" | "deny"): void {
  const gate = harness.permission as unknown as { responses: string[] };
  gate.responses.push(response);
}

const PLUGIN = "reload-plugin";
const REF = `file:${PLUGIN}`;

/** 内置目录：base-stub 定义 central，reload-plugin 的针才有处可扎。 */
function builtinsWithCentral(): Map<string, () => Promise<import("../../../src/v2/kernel/index.js").Plugin>> {
  return new Map([["builtin:base-stub", async () => centralStubPlugin()]]);
}

function assemblyWithReloadPlugin(): unknown[] {
  return [{ ref: "builtin:base-stub" }, { ref: REF }];
}

function writeReloadFixture(tmp: TmpWorkspace, version: string): void {
  tmp.writePlugin(PLUGIN, reloadPluginFiles(version));
}

function bumpMtime(tmp: TmpWorkspace): void {
  const entry = tmp.path(".warpcode", "plugins", PLUGIN, "index.ts");
  const future = new Date(Date.now() + 5_000);
  utimesSync(entry, future, future);
}

/** 经新快照读取 reloadMarker 脏腑版本（preheat 保证 locator 同步读命中已构造实例）。 */
async function readVersion(kernel: import("../../../src/v2/kernel/index.js").Kernel): Promise<string> {
  await kernel.preheat("reloadMarker");
  const snap = kernel.snapshot();
  try {
    return (snap.zang.reloadMarker as { version: string }).version;
  } finally {
    snap.release();
  }
}

describe("v2 loader reload 热替换", () => {
  it("无在飞句柄：旧针 Disposer 执行、旧脏腑 dispose、投影成对事件、新版本立即可读", async () => {
    const tmp = makeTmpWorkspace();
    try {
      writeReloadFixture(tmp, "v1");
      tmp.write(".warpcode/assembly.jsonc", JSON.stringify({ plugins: assemblyWithReloadPlugin() }));
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        autoTrust: true,
        builtins: builtinsWithCentral(),
      });
      const projectionEvents = collectLoaderEvents(harness.projection);

      const needleTrace: string[] = [];
      const disposed: string[] = [];
      harness.kernel.events.subscribe("meridian:needle:added", (p) => needleTrace.push(`added:${p.plugin}`));
      harness.kernel.events.subscribe("meridian:needle:removed", (p) => needleTrace.push(`removed:${p.plugin}`));
      harness.kernel.events.subscribe("service:disposed", (p) => disposed.push(p.key));

      await harness.loader.loadAssembly();
      expect(await readVersion(harness.kernel)).toBe("v1");
      const baselineNeedleEvents = needleTrace.length;

      writeReloadFixture(tmp, "v2");
      bumpMtime(tmp);
      await harness.loader.reload(PLUGIN);

      // 旧针先拔、新针后扎，插件名全程可追溯。
      expect(needleTrace.slice(baselineNeedleEvents)).toEqual([
        `removed:${PLUGIN}`,
        `added:${PLUGIN}`,
      ]);
      expect(disposed).toContain("reloadMarker");
      expect(await readVersion(harness.kernel)).toBe("v2");

      // 投影事件成对且带完整 ref；listMounted 里同名插件只有一个。
      expect(projectionEvents).toContainEqual({
        event: "pluginUnloaded",
        payload: { name: PLUGIN, ref: REF },
      });
      expect(projectionEvents).toContainEqual({
        event: "pluginLoaded",
        payload: { name: PLUGIN, ref: REF },
      });
      expect(harness.kernel.listMounted().filter((m) => m.name === PLUGIN)).toHaveLength(1);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("在飞快照句柄：reload 挂起等 flight 排空，旧装配跑完后才切换（gate 语义）", async () => {
    const tmp = makeTmpWorkspace();
    try {
      writeReloadFixture(tmp, "v1");
      tmp.write(".warpcode/assembly.jsonc", JSON.stringify({ plugins: assemblyWithReloadPlugin() }));
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        autoTrust: true,
        builtins: builtinsWithCentral(),
      });
      const disposed: string[] = [];
      harness.kernel.events.subscribe("service:disposed", (p) => disposed.push(p.key));

      await harness.loader.loadAssembly();

      // 模拟在飞 turn：preheat 后长期持有 turn 级快照句柄。
      await harness.kernel.preheat("reloadMarker");
      const flight = harness.kernel.snapshot();
      const oldVersion = (flight.zang.reloadMarker as { version: string }).version;
      expect(oldVersion).toBe("v1");

      writeReloadFixture(tmp, "v2");
      bumpMtime(tmp);
      const reloadPromise = harness.loader.reload(PLUGIN);

      // 句柄未释放：reload 卡在旧脏腑退役等待上，旧 locator 仍读到 v1，dispose 未发生。
      expect(await isSettled(reloadPromise)).toBe(false);
      expect((flight.zang.reloadMarker as { version: string }).version).toBe("v1");
      expect(disposed).not.toContain("reloadMarker");

      // flight 结束释放句柄：退役唤醒，reload 收尾，新装配可见。
      flight.release();
      await reloadPromise;
      expect(disposed).toContain("reloadMarker");
      expect(await readVersion(harness.kernel)).toBe("v2");
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("同名并发 reload：按调用序串行，两次都完成且最终只有一个插件实例", async () => {
    const tmp = makeTmpWorkspace();
    try {
      writeReloadFixture(tmp, "v1");
      tmp.write(".warpcode/assembly.jsonc", JSON.stringify({ plugins: assemblyWithReloadPlugin() }));
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        autoTrust: true,
        builtins: builtinsWithCentral(),
      });
      const events = collectLoaderEvents(harness.projection);
      await harness.loader.loadAssembly();
      // spy 装在初始装配之后：只统计两次 reload 各自的一次 remount。
      const mountSpy = vi.spyOn(harness.kernel, "mount");

      writeReloadFixture(tmp, "v2");
      bumpMtime(tmp);
      // 不 await 连发两次：第二个 doReload 必须等第一个完整 unmount/mount 后才起步。
      const first = harness.loader.reload(PLUGIN);
      const second = harness.loader.reload(PLUGIN);
      await Promise.all([first, second]);

      expect(mountSpy).toHaveBeenCalledTimes(2);
      expect(events.filter((e) => e.event === "pluginUnloaded")).toHaveLength(2);
      expect(events.filter((e) => e.event === "pluginLoaded" && (e.payload as { name: string }).name === PLUGIN)).toHaveLength(3);
      expect(harness.kernel.listMounted().filter((m) => m.name === PLUGIN)).toHaveLength(1);
      expect(await readVersion(harness.kernel)).toBe("v2");
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("构建失败后修正代码：descriptor 保留使同名 reload 可重试，成功后插件恢复且只装载一次", async () => {
    const tmp = makeTmpWorkspace();
    try {
      writeReloadFixture(tmp, "v1");
      tmp.write(".warpcode/assembly.jsonc", JSON.stringify({ plugins: assemblyWithReloadPlugin() }));
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        autoTrust: true,
        builtins: builtinsWithCentral(),
      });
      const events = collectLoaderEvents(harness.projection);
      await harness.loader.loadAssembly();
      expect(await readVersion(harness.kernel)).toBe("v1");
      // 订阅在初始装载之前，基线含一次 pluginLoaded；失败断言只看基线之后的增量。
      const baseline = events.length;

      // 故意写入语法非法的 TS：esbuild 构建失败，reload 以 rejection 收口。
      tmp.writePlugin(PLUGIN, {
        "plugin.json": JSON.stringify({ name: PLUGIN, entry: "index.ts" }),
        "index.ts": "const broken = (;\n",
      });
      bumpMtime(tmp);
      // β3 起 rejection 消息是归一化单行诊断（插件相对路径 + 1-based 行列），
      // 不再透传 esbuild 的 "Build failed" 多行原文——与 pluginLoadError 事件同源。
      await expect(harness.loader.reload(PLUGIN)).rejects.toThrow(
        /index\.ts:1:\d+: Unexpected/,
      );

      // 失败后内核视角插件已卸载，但 loader 仍保留登记地址（恢复的前提）。
      const failureDelta = events.slice(baseline).map((e) => e.event);
      expect(harness.kernel.listMounted().some((m) => m.name === PLUGIN)).toBe(false);
      expect(failureDelta).toContain("pluginUnloaded");
      expect(failureDelta).not.toContain("pluginLoaded");

      // 修正代码后同名 reload：不报"未装载"，重跑流水线成功恢复。
      writeReloadFixture(tmp, "v2");
      bumpMtime(tmp);
      await harness.loader.reload(PLUGIN);

      expect(harness.kernel.listMounted().filter((m) => m.name === PLUGIN)).toHaveLength(1);
      expect(await readVersion(harness.kernel)).toBe("v2");
      // 重试时没有活实例可卸：只补一次 pluginLoaded，不产生第二个 pluginUnloaded。
      // 按插件名过滤：base-stub 的初始装载事件不计入本插件账本。
      const unloaded = events.filter(
        (e) => e.event === "pluginUnloaded" && (e.payload as { name: string }).name === PLUGIN,
      ).length;
      const loaded = events.filter(
        (e) => e.event === "pluginLoaded" && (e.payload as { name: string }).name === PLUGIN,
      ).length;
      expect(unloaded).toBe(1);
      expect(loaded).toBe(2); // 初始装载 + 重试成功
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("信任 deny 后插件卸载但登记保留：再次 reload 改答 allow 即恢复", async () => {
    const tmp = makeTmpWorkspace();
    try {
      writeReloadFixture(tmp, "v1");
      tmp.write(".warpcode/assembly.jsonc", JSON.stringify({ plugins: assemblyWithReloadPlugin() }));
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: builtinsWithCentral(),
      });
      enqueue(harness, "allow-once");
      await harness.loader.loadAssembly();
      expect(harness.kernel.listMounted().some((m) => m.name === PLUGIN)).toBe(true);

      // hash 漂移后 reload：本次 deny，插件静默保持卸载态。
      writeReloadFixture(tmp, "v2");
      bumpMtime(tmp);
      enqueue(harness, "deny");
      await harness.loader.reload(PLUGIN);
      expect(harness.kernel.listMounted().some((m) => m.name === PLUGIN)).toBe(false);

      // 再 reload 重新走信任询问：改答 allow-once 后插件恢复为 v2。
      enqueue(harness, "allow-once");
      await harness.loader.reload(PLUGIN);
      expect(harness.permission.calls).toHaveLength(3);
      expect(harness.kernel.listMounted().filter((m) => m.name === PLUGIN)).toHaveLength(1);
      expect(await readVersion(harness.kernel)).toBe("v2");
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("从未登记的名字 reload：仍然 rejection，错误列出 loader 已登记插件", async () => {
    const tmp = makeTmpWorkspace();
    try {
      writeReloadFixture(tmp, "v1");
      tmp.write(".warpcode/assembly.jsonc", JSON.stringify({ plugins: assemblyWithReloadPlugin() }));
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        autoTrust: true,
        builtins: builtinsWithCentral(),
      });
      await harness.loader.loadAssembly();

      await expect(harness.loader.reload("ghost")).rejects.toThrow(/未装载/);
      await expect(harness.loader.reload("ghost")).rejects.toThrow(PLUGIN);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

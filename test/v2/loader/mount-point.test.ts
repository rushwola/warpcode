/**
 * 单轨装配验证：builtin/file 两路在唯一 mount 点汇聚、信任询问流水线
 * （deny/allow-once/allow-always/hash 漂移重问）、失败跳过与其余继续、默认装配。
 */
import { describe, expect, it, vi } from "vitest";
import { existsSync, utimesSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "../../../src/v2/kernel/index.js";
import {
  BROKEN_PLUGIN_FILES,
  OK_PLUGIN_FILES,
  centralStubPlugin,
  collectLoaderEvents,
  makeLoaderHarness,
  type LoaderHarness,
} from "../support/loader-harness.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";

/** 内置插件 stub：空 setup，只用于验证 builtin thunk 路径。 */
function stubBuiltin(name: string): Plugin {
  return { name, setup() {} };
}

function builtinsOf(...names: string[]): Map<string, () => Promise<Plugin>> {
  return new Map(names.map((name) => [`builtin:${name}`, async () => stubBuiltin(name)]));
}

/** 需要扎针的 file 插件场景：内置目录里先放 central 定义者（替身 base 插件）。 */
function builtinsWithCentral(): Map<string, () => Promise<Plugin>> {
  const map = new Map<string, () => Promise<Plugin>>();
  map.set("builtin:base-stub", async () => centralStubPlugin());
  return map;
}

function writeAssembly(tmp: TmpWorkspace, plugins: unknown[]): void {
  tmp.write(".warpcode/assembly.jsonc", JSON.stringify({ plugins }, null, 2));
}

function loadedNames(events: Array<{ event: string; payload: unknown }>): string[] {
  return events.filter((e) => e.event === "pluginLoaded").map((e) => (e.payload as { name: string }).name);
}

/**
 * 取第 n 条信任询问并按 kind 收窄到 plugin_trust 成员。
 * α3 起 calls 是判别联合（新增 tool_confirm），访问 plugin/hash 前必须先过类型守卫。
 */
function trustCall(harness: LoaderHarness, index: number): { plugin: string; hash: string } {
  const prompt = harness.permission.calls[index];
  if (!prompt || prompt.kind !== "plugin_trust") {
    throw new Error(`第 ${index} 条询问不是 plugin_trust：${JSON.stringify(prompt)}`);
  }
  return prompt;
}

describe("v2 loader 单轨汇聚与默认装配", () => {
  it("builtin 与 file 两路汇聚到同一个 kernel.mount 调用点，事件序即清单序", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      // base-stub 先定义 central 经络，ok-plugin 才能往其穴道扎针（同生产装配序）。
      writeAssembly(tmp, [
        { ref: "builtin:base-stub" },
        { ref: "builtin:stub-one" },
        { ref: "file:ok-plugin" },
      ]);
      const builtins = builtinsWithCentral();
      builtins.set("builtin:stub-one", async () => stubBuiltin("stub-one"));
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins,
        autoTrust: true,
      });
      const events = collectLoaderEvents(harness.projection);
      const mountSpy = vi.spyOn(harness.kernel, "mount");

      await harness.loader.loadAssembly();

      expect(mountSpy).toHaveBeenCalledTimes(3);
      expect(mountSpy.mock.calls.map(([plugin]) => plugin.name)).toEqual([
        "base-stub",
        "stub-one",
        "ok-plugin",
      ]);
      expect(loadedNames(events)).toEqual(["base-stub", "stub-one", "ok-plugin"]);
      expect(events.map((e) => (e.payload as { ref?: string }).ref)).toEqual([
        "builtin:base-stub",
        "builtin:stub-one",
        "file:ok-plugin",
      ]);
      expect(harness.kernel.listMounted().map((m) => m.name)).toEqual(
        expect.arrayContaining(["plugin-loader", "base-stub", "stub-one", "ok-plugin"]),
      );
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("装配清单缺失：回退内置三件套默认人体", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: builtinsOf("core-zang", "base", "turn-runner"),
        autoTrust: true,
      });
      const events = collectLoaderEvents(harness.projection);

      await harness.loader.loadAssembly();

      expect(loadedNames(events)).toEqual(["core-zang", "base", "turn-runner"]);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("enabled:false 静默跳过：无事件、无 mount、无报错", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      writeAssembly(tmp, [
        // base-stub 先定义 central 经络，ok-plugin 事后 mount 时才有穴道可扎。
        { ref: "builtin:base-stub", enabled: true },
        { ref: "builtin:stub-one", enabled: true },
        { ref: "file:ok-plugin", enabled: false },
      ]);
      const builtins = builtinsWithCentral();
      builtins.set("builtin:stub-one", async () => stubBuiltin("stub-one"));
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins,
        autoTrust: true,
      });
      const events = collectLoaderEvents(harness.projection);
      const mountSpy = vi.spyOn(harness.kernel, "mount");

      await harness.loader.loadAssembly();

      expect(mountSpy).toHaveBeenCalledTimes(2);
      expect(loadedNames(events)).toEqual(["base-stub", "stub-one"]);
      expect(events.some((e) => e.event === "pluginLoadError")).toBe(false);

      // β3：disabled 条目已登记描述符，事后不重启直接 mount 即可补装。
      await harness.loader.mount("ok-plugin");
      expect(harness.kernel.listMounted().some((m) => m.name === "ok-plugin")).toBe(true);
      expect(loadedNames(events)).toEqual(["base-stub", "stub-one", "ok-plugin"]);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("loader 注册 projection 与 permission 两个宿主机制件", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const harness = await makeLoaderHarness({ root: tmp.dir });
      await harness.kernel.preheat("projection", "permission");
      const snap = harness.kernel.snapshot();
      try {
        expect(snap.zang.projection).toBe(harness.projection);
        expect(snap.zang.permission).toBe(harness.permission);
      } finally {
        snap.release();
      }
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("v2 loader 信任询问流水线", () => {
  it("deny：投影 pluginTrustDenied 后跳过，不 mount、不写 trust.json", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      writeAssembly(tmp, [{ ref: "file:ok-plugin" }]);
      const harness = await makeLoaderHarness({ root: tmp.dir });
      const events = collectLoaderEvents(harness.projection);
      const mountSpy = vi.spyOn(harness.kernel, "mount");
      // 经构造器队列预置应答：deny。
      enqueue(harness, "deny");

      await harness.loader.loadAssembly();

      expect(harness.permission.calls).toHaveLength(1);
      expect(trustCall(harness, 0).plugin).toBe("ok-plugin");
      expect(trustCall(harness, 0).hash).toMatch(/^[0-9a-f]{64}$/);
      expect(events.some((e) => e.event === "pluginTrustDenied")).toBe(true);
      expect(mountSpy).not.toHaveBeenCalled();
      expect(existsSync(tmp.path(".warpcode", "plugins", "trust.json"))).toBe(false);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("allow-once：本进程 mount 但不写盘；同 hash reload 不重问，产物变更才重新询问", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      writeAssembly(tmp, [{ ref: "builtin:base-stub" }, { ref: "file:ok-plugin" }]);
      const harness = await makeLoaderHarness({ root: tmp.dir, builtins: builtinsWithCentral() });
      const events = collectLoaderEvents(harness.projection);
      enqueue(harness, "allow-once");

      await harness.loader.loadAssembly();

      expect(loadedNames(events)).toEqual(["base-stub", "ok-plugin"]);
      expect(existsSync(tmp.path(".warpcode", "plugins", "trust.json"))).toBe(false);

      // 同产物 reload：会话信任按 name+hash 命中，不产生第二次询问，插件正常 remount。
      await harness.loader.reload("ok-plugin");
      expect(harness.permission.calls).toHaveLength(1);
      expect(harness.kernel.listMounted().some((m) => m.name === "ok-plugin")).toBe(true);

      // 产物变更（hash 漂移）后 reload：会话信任失效必须重新询问；
      // 本次 deny：插件保持卸载态，事件交代去向。
      tmp.writePlugin("ok-plugin", {
        ...OK_PLUGIN_FILES,
        "index.ts": OK_PLUGIN_FILES["index.ts"].replace(
          'name: "ok-plugin",',
          'name: "ok-plugin",\n  driftMarker: "once-drift",',
        ),
      });
      const entry = tmp.path(".warpcode", "plugins", "ok-plugin", "index.ts");
      utimesSync(entry, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
      enqueue(harness, "deny");
      await harness.loader.reload("ok-plugin");
      expect(harness.permission.calls).toHaveLength(2);
      expect(events.map((e) => e.event)).toContain("pluginUnloaded");
      expect(events.map((e) => e.event)).toContain("pluginTrustDenied");
      expect(harness.kernel.listMounted().some((m) => m.name === "ok-plugin")).toBe(false);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("allow-always：写 trust.json；新进程（新 harness）零询问直接装载", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      writeAssembly(tmp, [{ ref: "builtin:base-stub" }, { ref: "file:ok-plugin" }]);

      const first = await makeLoaderHarness({ root: tmp.dir, builtins: builtinsWithCentral() });
      enqueue(first, "allow-always");
      await first.loader.loadAssembly();
      const trustFile = tmp.path(".warpcode", "plugins", "trust.json");
      expect(existsSync(trustFile)).toBe(true);
      const stored = JSON.parse(tmp.read(join(".warpcode", "plugins", "trust.json"))) as Record<
        string,
        { artifactHash: string }
      >;
      expect(stored["ok-plugin"].artifactHash).toMatch(/^[0-9a-f]{64}$/);
      await first.cleanup();

      // 第二个 harness 不预置任何应答：若发生询问，ScriptedPermission 会抛错并转 pluginLoadError。
      const second = await makeLoaderHarness({ root: tmp.dir, builtins: builtinsWithCentral() });
      const events = collectLoaderEvents(second.projection);
      await second.loader.loadAssembly();
      expect(second.permission.calls).toHaveLength(0);
      expect(loadedNames(events)).toEqual(["base-stub", "ok-plugin"]);
      await second.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("产物 hash 漂移：allow-always 之后改源码，reload 必须重新询问", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      writeAssembly(tmp, [{ ref: "builtin:base-stub" }, { ref: "file:ok-plugin" }]);
      const harness = await makeLoaderHarness({ root: tmp.dir, builtins: builtinsWithCentral() });
      enqueue(harness, "allow-always");
      await harness.loader.loadAssembly();
      const trustedHash = trustCall(harness, 0).hash;

      // 改写入口（真实代码变更——注释/未引用变量会被 esbuild 擦除，必须改导出对象本身）。
      tmp.writePlugin("ok-plugin", {
        ...OK_PLUGIN_FILES,
        "index.ts": OK_PLUGIN_FILES["index.ts"].replace(
          'name: "ok-plugin",',
          'name: "ok-plugin",\n  driftMarker: "hash-drift-v2",',
        ),
      });
      const entry = tmp.path(".warpcode", "plugins", "ok-plugin", "index.ts");
      utimesSync(entry, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));

      enqueue(harness, "deny");
      await harness.loader.reload("ok-plugin");

      expect(harness.permission.calls).toHaveLength(2);
      expect(trustCall(harness, 1).hash).not.toBe(trustedHash);
      expect(harness.kernel.listMounted().some((m) => m.name === "ok-plugin")).toBe(false);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("v2 loader 失败处理", () => {
  it("plugin.json 名与 default export 名不一致：loud fail 且不 mount", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("mismatch-a", {
        "plugin.json": JSON.stringify({ name: "mismatch-a" }),
        "index.ts": `export default { name: "mismatch-b", setup() {} };`,
      });
      writeAssembly(tmp, [{ ref: "file:mismatch-a" }]);
      const harness = await makeLoaderHarness({ root: tmp.dir, autoTrust: true });
      const events = collectLoaderEvents(harness.projection);

      await harness.loader.loadAssembly();

      const errorEvent = events.find((e) => e.event === "pluginLoadError");
      expect(errorEvent).toBeDefined();
      expect((errorEvent?.payload as { name?: string }).name).toBe("mismatch-a");
      expect((errorEvent?.payload as { message: string }).message).toMatch(/不一致/);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("构建失败：pluginLoadError 带诊断，同清单其余插件照常装配", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("broken-plugin", BROKEN_PLUGIN_FILES);
      writeAssembly(tmp, [{ ref: "builtin:stub-one" }, { ref: "file:broken-plugin" }]);
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: builtinsOf("stub-one"),
        autoTrust: true,
      });
      const events = collectLoaderEvents(harness.projection);

      await harness.loader.loadAssembly();

      const errorEvent = events.find((e) => e.event === "pluginLoadError");
      expect(errorEvent).toBeDefined();
      const payload = errorEvent?.payload as {
        name?: string;
        message: string;
        diagnostics?: Array<{ file: string; line: number; column: number; target: string }>;
      };
      expect(payload.name).toBe("broken-plugin");
      expect(payload.message.length).toBeGreaterThan(0);
      // β3：构建失败带结构化诊断，工作室可直接跳位（1-based 坐标、host 半标签）。
      expect(payload.diagnostics).toBeDefined();
      expect(payload.diagnostics?.[0]).toMatchObject({
        file: "index.ts",
        line: 1,
        target: "host",
      });
      expect((payload.diagnostics?.[0].column ?? 0)).toBeGreaterThanOrEqual(1);
      // 坏插件不阻塞 builtin。
      expect(loadedNames(events)).toEqual(["stub-one"]);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("未知内置 ref 与未装载插件 reload：分别走 pluginLoadError 与 rejection", async () => {
    const tmp = makeTmpWorkspace();
    try {
      writeAssembly(tmp, [{ ref: "builtin:ghost" }]);
      const harness = await makeLoaderHarness({ root: tmp.dir, builtins: new Map() });
      const events = collectLoaderEvents(harness.projection);

      await harness.loader.loadAssembly();
      expect((events.find((e) => e.event === "pluginLoadError")?.payload as { message: string }).message).toMatch(
        /未知内置/,
      );

      await expect(harness.loader.reload("never-loaded")).rejects.toThrow(/未装载/);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

/**
 * 向已构造的 ScriptedPermission 追加应答。
 * 响应队列是私有字段，测试经此助手表达"接下来的询问这样答"，避免暴露支架内部结构。
 */
function enqueue(harness: LoaderHarness, response: "allow-always" | "allow-once" | "deny"): void {
  const gate = harness.permission as unknown as { responses: string[] };
  gate.responses.push(response);
}

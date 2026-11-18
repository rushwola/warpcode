/**
 * β3 loader 装配操作面测试：mount/unmount 生命周期、checkBuild 只构建不装载、
 * 双半插件的 client 帧透传与联合 hash 信任漂移。
 *
 * 单轨原则不变：浏览器来的 mount 指令与启动期 loadAssembly 走同一个 loader 闭包、
 * 同一套信任门与同一个 mountPlugin 汇聚点，不存在第二条特权装载路径。
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "../../../src/v2/kernel/index.js";
import type { PermissionResponse } from "../../../src/v2/contract/commands.js";
import type { ProjectionEvents } from "../../../src/v2/contract/events.js";
import {
  OK_CLIENT_PLUGIN_FILES,
  OK_PLUGIN_FILES,
  centralStubPlugin,
  collectLoaderEvents,
  makeLoaderHarness,
  type LoaderHarness,
} from "../support/loader-harness.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";

type BuildResult = ProjectionEvents["pluginBuildResult"];
type LoadedPayload = ProjectionEvents["pluginLoaded"];

const HASH_64 = /^[0-9a-f]{64}$/;

function writeAssembly(tmp: TmpWorkspace, plugins: unknown[]): void {
  tmp.write(".warpcode/assembly.jsonc", JSON.stringify({ plugins }, null, 2));
}

/** 与 mount-point.test.ts 同型的应答入队助手（响应队列是支架私有字段）。 */
function enqueue(harness: LoaderHarness, response: PermissionResponse): void {
  const gate = harness.permission as unknown as { responses: PermissionResponse[] };
  gate.responses.push(response);
}

function collectBuildResults(harness: LoaderHarness): BuildResult[] {
  const results: BuildResult[] = [];
  harness.projection.subscribe("pluginBuildResult", (payload) =>
    results.push(payload as BuildResult),
  );
  return results;
}

function isMounted(harness: LoaderHarness, name: string): boolean {
  return harness.kernel.listMounted().some((m) => m.name === name);
}

function builtinsOf(...names: string[]): Map<string, () => Promise<Plugin>> {
  return new Map(names.map((name) => [`builtin:${name}`, async () => ({ name, setup() {} })]));
}

/**
 * file 插件 fixture 的针扎在 central 经络上，装载它们的用例都要先挂 central 定义者
 * （生产装配里 base 插件承担这个角色），与 mount-point.test.ts 同型。
 */
function builtinsWithCentral(): Map<string, () => Promise<Plugin>> {
  return new Map([["builtin:base-stub", async () => centralStubPlugin()]]);
}

describe("v2 loader β3 mount/unmount 生命周期", () => {
  it("disabled 条目可事后 mount，unmount 后可再 mount，描述符全程保留", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      writeAssembly(tmp, [
        { ref: "builtin:base-stub" },
        { ref: "file:ok-plugin", enabled: false },
      ]);
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: builtinsWithCentral(),
        autoTrust: true,
      });
      const events = collectLoaderEvents(harness.projection);
      await harness.loader.loadAssembly();
      expect(isMounted(harness, "ok-plugin")).toBe(false);

      await harness.loader.mount("ok-plugin");
      expect(isMounted(harness, "ok-plugin")).toBe(true);

      await harness.loader.unmount("ok-plugin");
      expect(isMounted(harness, "ok-plugin")).toBe(false);

      // 描述符保留使再 mount 不需要重新读清单之外的任何状态。
      await harness.loader.mount("ok-plugin");
      expect(isMounted(harness, "ok-plugin")).toBe(true);

      const loaded = events.filter(
        (e) => e.event === "pluginLoaded" && (e.payload as { name: string }).name === "ok-plugin",
      );
      const unloaded = events.filter(
        (e) => e.event === "pluginUnloaded" && (e.payload as { name: string }).name === "ok-plugin",
      );
      expect(loaded).toHaveLength(2);
      expect(unloaded).toHaveLength(1);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("重名 mount 拒绝、未知名 mount/unmount 报错、已卸载态 unmount 幂等", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      writeAssembly(tmp, [
        { ref: "builtin:base-stub" },
        { ref: "file:ok-plugin" },
      ]);
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: builtinsWithCentral(),
        autoTrust: true,
      });
      await harness.loader.loadAssembly();

      await expect(harness.loader.mount("ok-plugin")).rejects.toThrow(/已装载/);
      await expect(harness.loader.mount("ghost")).rejects.toThrow(/不在装配清单/);
      await expect(harness.loader.unmount("ghost")).rejects.toThrow(/未经 loader 登记/);

      await harness.loader.unmount("ok-plugin");
      // 对已是卸载态的名字再卸一次：幂等成功而不是二次报错（UI 重试友好）。
      await expect(harness.loader.unmount("ok-plugin")).resolves.toBeUndefined();
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("builtin 同轨：disabled 内置件可 mount、unmount、再 mount", async () => {
    const tmp = makeTmpWorkspace();
    try {
      writeAssembly(tmp, [{ ref: "builtin:stub-one", enabled: false }]);
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: builtinsOf("stub-one"),
        autoTrust: true,
      });
      await harness.loader.loadAssembly();
      expect(isMounted(harness, "stub-one")).toBe(false);

      await harness.loader.mount("stub-one");
      expect(isMounted(harness, "stub-one")).toBe(true);
      await harness.loader.unmount("stub-one");
      expect(isMounted(harness, "stub-one")).toBe(false);
      await harness.loader.mount("stub-one");
      expect(isMounted(harness, "stub-one")).toBe(true);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("信任 deny 后保持卸载态，再次 mount 重新询问且 allow-once 可恢复", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      writeAssembly(tmp, [
        { ref: "builtin:base-stub" },
        { ref: "file:ok-plugin", enabled: false },
      ]);
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: builtinsWithCentral(),
      });
      const events = collectLoaderEvents(harness.projection);
      await harness.loader.loadAssembly();

      enqueue(harness, "deny");
      await harness.loader.mount("ok-plugin"); // deny 是正常用户决策，不抛 rejection。
      expect(isMounted(harness, "ok-plugin")).toBe(false);
      expect(harness.permission.calls).toHaveLength(1);
      expect(events.some((e) => e.event === "pluginTrustDenied")).toBe(true);

      enqueue(harness, "allow-once");
      await harness.loader.mount("ok-plugin");
      expect(isMounted(harness, "ok-plugin")).toBe(true);
      expect(harness.permission.calls).toHaveLength(2);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("并发同名 mount 串行化：第二个拿重名 rejection，内核只 mount 一次", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      writeAssembly(tmp, [
        { ref: "builtin:base-stub" },
        { ref: "file:ok-plugin", enabled: false },
      ]);
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: builtinsWithCentral(),
        autoTrust: true,
      });
      const mountSpy = vi.spyOn(harness.kernel, "mount");
      await harness.loader.loadAssembly();

      const [first, second] = await Promise.allSettled([
        harness.loader.mount("ok-plugin"),
        harness.loader.mount("ok-plugin"),
      ]);

      expect(first.status).toBe("fulfilled");
      expect(second.status).toBe("rejected");
      const reason = (second as PromiseRejectedResult).reason as Error;
      expect(reason.message).toMatch(/已装载/);
      const pluginCalls = mountSpy.mock.calls.filter(
        ([candidate]) => (candidate as Plugin).name === "ok-plugin",
      );
      expect(pluginCalls).toHaveLength(1);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("v2 loader β3 checkBuild 只构建不装载", () => {
  it("host-only 全绿：回程带 requestId、targets 与字节数，不询问不装载", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      writeAssembly(tmp, [{ ref: "file:ok-plugin", enabled: false }]);
      const harness = await makeLoaderHarness({ root: tmp.dir });
      const results = collectBuildResults(harness);

      await harness.loader.checkBuild("ok-plugin", "req-1");

      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        requestId: "req-1",
        name: "ok-plugin",
        ok: true,
        diagnostics: [],
        targets: ["host"],
      });
      expect(results[0].bundleBytes?.host).toBeGreaterThan(0);
      expect(results[0].bundleBytes?.client).toBeUndefined();
      // 只构建：没有信任询问、没有内核 mount。
      expect(harness.permission.calls).toHaveLength(0);
      expect(isMounted(harness, "ok-plugin")).toBe(false);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("host 半语法错：ok=false、targets 为空、诊断带插件相对路径与 host 标签", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("broken-plugin", {
        "plugin.json": JSON.stringify({ name: "broken-plugin", entry: "index.ts" }),
        "index.ts": "const broken = (;\n",
      });
      const harness = await makeLoaderHarness({ root: tmp.dir });
      const results = collectBuildResults(harness);

      await harness.loader.checkBuild("broken-plugin", "req-2");

      expect(results[0].ok).toBe(false);
      expect(results[0].targets).toEqual([]);
      expect(results[0].diagnostics[0]).toMatchObject({
        file: "index.ts",
        line: 1,
        target: "host",
      });
      expect(results[0].diagnostics[0].column).toBeGreaterThanOrEqual(1);
      expect(results[0].bundleBytes).toBeUndefined();
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("双半全绿：targets 含两半，client 字节数一并回程", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-client-plugin", OK_CLIENT_PLUGIN_FILES);
      const harness = await makeLoaderHarness({ root: tmp.dir });
      const results = collectBuildResults(harness);

      await harness.loader.checkBuild("ok-client-plugin", "req-3");

      expect(results[0].ok).toBe(true);
      expect(results[0].targets).toEqual(["host", "client"]);
      expect(results[0].bundleBytes?.host).toBeGreaterThan(0);
      expect(results[0].bundleBytes?.client).toBeGreaterThan(0);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("client 半坏 host 半好：诊断标 client，host 仍计入 targets，一轮看全两半", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("dual-broken", {
        "plugin.json": JSON.stringify({
          name: "dual-broken",
          entry: "index.ts",
          clientEntry: "client/index.tsx",
        }),
        "index.ts": "export {};\n",
        "client/index.tsx": "const broken = (;\n",
      });
      const harness = await makeLoaderHarness({ root: tmp.dir });
      const results = collectBuildResults(harness);

      await harness.loader.checkBuild("dual-broken", "req-4");

      expect(results[0].ok).toBe(false);
      expect(results[0].targets).toEqual(["host"]);
      expect(results[0].diagnostics).toHaveLength(1);
      expect(results[0].diagnostics[0].target).toBe("client");
      expect(results[0].diagnostics[0].file).toBe("client/index.tsx");
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("未知插件与坏清单：都按 requestId 回程失败，不产生悬挂等待", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("bad-manifest", {
        "plugin.json": "{ 不是合法 json",
        "index.ts": "export {};\n",
      });
      const harness = await makeLoaderHarness({ root: tmp.dir });
      const results = collectBuildResults(harness);

      await harness.loader.checkBuild("ghost", "req-5");
      await harness.loader.checkBuild("bad-manifest", "req-6");

      expect(results).toHaveLength(2);
      expect(results[0]).toMatchObject({ requestId: "req-5", ok: false, targets: [] });
      expect(results[1]).toMatchObject({
        requestId: "req-6",
        ok: false,
        targets: [],
      });
      expect(results[1].diagnostics[0].file).toBe("plugin.json");
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("v2 loader β3 双半装载与联合信任", () => {
  it("pluginLoaded：双半带 client 帧（入口 + 联合 hash），host-only 无该字段", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-client-plugin", OK_CLIENT_PLUGIN_FILES);
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      writeAssembly(tmp, [
        { ref: "builtin:base-stub" },
        { ref: "file:ok-client-plugin" },
        { ref: "file:ok-plugin" },
      ]);
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: builtinsWithCentral(),
        autoTrust: true,
      });
      const events = collectLoaderEvents(harness.projection);

      await harness.loader.loadAssembly();

      const dual = events.find(
        (e) => e.event === "pluginLoaded" && (e.payload as { name: string }).name === "ok-client-plugin",
      );
      const dualPayload = dual?.payload as LoadedPayload;
      expect(dualPayload.client?.entry).toBe("client/index.tsx");
      expect(HASH_64.test(dualPayload.client?.artifactHash ?? "")).toBe(true);

      const hostOnly = events.find(
        (e) => e.event === "pluginLoaded" && (e.payload as { name: string }).name === "ok-plugin",
      );
      expect((hostOnly?.payload as LoadedPayload).client).toBeUndefined();
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("client 半构建失败阻断装载，pluginLoadError 诊断标 client", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("dual-broken", {
        "plugin.json": JSON.stringify({
          name: "dual-broken",
          entry: "index.ts",
          clientEntry: "client/index.tsx",
        }),
        "index.ts": "export {};\n",
        "client/index.tsx": "const broken = (;\n",
      });
      writeAssembly(tmp, [{ ref: "file:dual-broken" }]);
      const harness = await makeLoaderHarness({ root: tmp.dir, autoTrust: true });
      const events = collectLoaderEvents(harness.projection);

      await harness.loader.loadAssembly();

      expect(isMounted(harness, "dual-broken")).toBe(false);
      const errorEvent = events.find((e) => e.event === "pluginLoadError");
      const payload = errorEvent?.payload as {
        diagnostics?: Array<{ target: string }>;
      };
      expect(payload.diagnostics?.[0].target).toBe("client");
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("联合 hash：host-only 信任记录命中不重问，加 client 半后 hash 漂移必须重新询问", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      writeAssembly(tmp, [
        { ref: "builtin:base-stub" },
        // disabled 启动：把首次信任询问留给后面的 mount，避免 loadAssembly 提前消耗应答。
        { ref: "file:ok-plugin", enabled: false },
      ]);
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: builtinsWithCentral(),
      });
      await harness.loader.loadAssembly();
      expect(harness.permission.calls).toHaveLength(0);

      // 首次 allow-always：trust.json 落盘一条 host-only 联合 hash（与 α2 单产物恒等）。
      enqueue(harness, "allow-always");
      await harness.loader.mount("ok-plugin");
      expect(isMounted(harness, "ok-plugin")).toBe(true);
      expect(harness.permission.calls).toHaveLength(1);

      // 同产物 reload：持久信任命中，零新增询问。
      await harness.loader.reload("ok-plugin");
      expect(harness.permission.calls).toHaveLength(1);

      // trust.json 形状零改：仍是 name → {artifactHash, trustedAt}。
      const trustStore = JSON.parse(
        readFileSync(join(tmp.dir, ".warpcode", "plugins", "trust.json"), "utf8"),
      ) as Record<string, { artifactHash: string; trustedAt: string }>;
      expect(HASH_64.test(trustStore["ok-plugin"].artifactHash)).toBe(true);
      expect(typeof trustStore["ok-plugin"].trustedAt).toBe("string");

      // 加上 client 半：联合 hash = sha256(host ++ client)，与存量记录不等，必须重问。
      tmp.writePlugin("ok-plugin", {
        "plugin.json": JSON.stringify({
          name: "ok-plugin",
          entry: "index.ts",
          clientEntry: "client/index.tsx",
        }),
        "index.ts": OK_PLUGIN_FILES["index.ts"],
        "client/index.tsx": "export function mountClient(): string { return 'ui'; }\n",
      });
      enqueue(harness, "deny");
      await harness.loader.reload("ok-plugin");
      expect(harness.permission.calls).toHaveLength(2);
      expect(isMounted(harness, "ok-plugin")).toBe(false); // deny 后保持卸载态。
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

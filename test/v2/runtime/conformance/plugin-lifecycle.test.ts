/**
 * β3 插件生命周期指令的双载体符合性（spec §7 同构纪律）。
 *
 * pluginsBuild / pluginsMount / pluginsUnmount / configNamespaces 四条新指令
 * 分别经 InProcessCarrier 与 HttpWsCarrier 各跑一遍，归一化后的事件轨迹必须
 * 逐事件相等——投影契约是两种载体的唯一共同语言，任何导线变形都会在这里暴露。
 *
 * 起点插件在装配清单里显式 enabled:false：启动期登记但不挂载，正好覆盖
 * "浏览器工作室新建插件后不重启直接 mount"的 β3 主路径。信任回路走生产
 * PermissionGate（不换脚本替身）：mount 触发 permissionRequested 投影事件，
 * 测试再经同一条载体发 respondPermission 应答——两载体跑的是完全同构的回路。
 */
import { describe, expect, it } from "vitest";
import { makeTmpWorkspace, type TmpWorkspace } from "../../support/tmp-workspace.js";
import {
  assertClockDiscipline,
  attachEnvironment,
  buildRuntime,
  normalizeTrace,
  queueLlmFactory,
  textAnswerScript,
  type CarrierKind,
  type Trace,
} from "./harness.js";

const PLUGIN_NAME = "life-plugin";

/** 最小 host-only 插件：空 setup 加一个命名针原语（β4 素材枚举的载体）。 */
function lifePluginFiles(): Record<string, string> {
  return {
    "plugin.json": JSON.stringify(
      { name: PLUGIN_NAME, version: "0.0.1", entry: "index.ts" },
      null,
      2,
    ),
    "index.ts": `import type { Plugin } from "warpcode/kernel-types";
export const lifeNeedle = {
  __warpcodePrimitive: "needle" as const,
  title: "生命周期测试针",
  kind: "observe" as const,
  handler: async (_qi: unknown, next: () => Promise<void>) => { await next(); },
};
const plugin: Plugin = {
  name: ${JSON.stringify(PLUGIN_NAME)},
  setup() {},
};
export default plugin;
`,
  };
}

/** 搭一个含 disabled file 插件的人体：core-zang 提供 config 脏腑，file 件只登记不挂载。 */
function prepareWorkspace(): TmpWorkspace {
  const tmp = makeTmpWorkspace("warpcode-conf-life-");
  tmp.writePlugin(PLUGIN_NAME, lifePluginFiles());
  tmp.write(
    ".warpcode/assembly.jsonc",
    JSON.stringify(
      {
        plugins: [
          { ref: "builtin:core-zang" },
          { ref: `file:${PLUGIN_NAME}`, enabled: false },
        ],
      },
      null,
      2,
    ),
  );
  return tmp;
}

/** 单条载体上的生命周期场景动作；返回留痕供逐载体断言与跨载体比对。 */
async function runLifecycleScenario(kind: CarrierKind): Promise<{
  trace: Trace;
  cleanup: () => Promise<void>;
}> {
  const tmp = prepareWorkspace();
  // 本场景不跑 turn，假 llm 只是 buildRuntime 的必备件，永不被调用。
  const { factory } = queueLlmFactory([textAnswerScript("msg-unused", "unused")]);
  const built = await buildRuntime(tmp, {
    llmFactory: factory,
    assemblyPath: tmp.path(".warpcode", "assembly.jsonc"),
    // 写一个确定存在的配置 namespace：configNamespaces 回程至少有一个可断言成员。
    observabilityConfig: { ringSize: 50 },
  });

  const env = await attachEnvironment(kind, built);
  const { carrier, trace } = env;

  const cleanup = async (): Promise<void> => {
    await env.disposeTransport();
    await built.dispose();
  };

  // 1) 只构建不装载：不触发信任询问，诊断按 requestId 回程。
  await carrier.send({ kind: "pluginsBuild", requestId: "life-build-1", name: PLUGIN_NAME });
  await trace.waitFor(
    (events) =>
      events.some(
        (e) => e.event === "pluginBuildResult" &&
        (e.payload as { requestId?: string }).requestId === "life-build-1",
      ),
    "pluginBuildResult 到达",
  );

  // 2) mount：先发起不 await——信任网关要等 respondPermission 应答才会收口。
  const mountSettled = carrier.send({ kind: "pluginsMount", name: PLUGIN_NAME });
  await trace.waitFor(
    (events) => events.some((e) => e.event === "permissionRequested"),
    "permissionRequested 到达",
  );
  const ask = trace.payloadOf("permissionRequested") as { requestId: string };
  await carrier.send({
    kind: "respondPermission",
    requestId: ask.requestId,
    response: "allow-always",
  });
  await mountSettled;
  await trace.waitFor(
    (events) =>
      events.some(
        (e) => e.event === "pluginLoaded" &&
        (e.payload as { name?: string }).name === PLUGIN_NAME,
      ),
    "pluginLoaded 到达",
  );

  // 2.5) β4 素材查询：挂载后的命名原语经 materialsResult 回程，两载体同形。
  await carrier.send({ kind: "materialsQuery", requestId: "life-mat-1" });
  await trace.waitFor(
    (events) =>
      events.some(
        (e) =>
          e.event === "materialsResult" &&
          (e.payload as { requestId?: string }).requestId === "life-mat-1",
      ),
    "materialsResult 到达",
  );
  const materialsFrame = trace.events.find(
    (e) =>
      e.event === "materialsResult" &&
      (e.payload as { requestId?: string }).requestId === "life-mat-1",
  );
  const items = (materialsFrame?.payload as { items?: Array<{ export: string }> }).items ?? [];
  if (!items.some((item) => item.export === "lifeNeedle")) {
    throw new Error("materialsResult 未包含 lifeNeedle 命名原语");
  }

  // 3) unmount：内核卸载、描述符保留。
  await carrier.send({ kind: "pluginsUnmount", name: PLUGIN_NAME });
  await trace.waitFor(
    (events) =>
      events.some(
        (e) => e.event === "pluginUnloaded" &&
        (e.payload as { name?: string }).name === PLUGIN_NAME,
      ),
    "pluginUnloaded 到达",
  );

  // 4) 配置 namespace 查询：复用 configResult 信封，namespaces 字段只在这里出现。
  await carrier.send({ kind: "configNamespaces", requestId: "life-cfg-1" });
  await trace.waitFor(
    (events) =>
      events.some(
        (e) => e.event === "configResult" &&
        (e.payload as { requestId?: string }).requestId === "life-cfg-1",
      ),
    "带 namespaces 的 configResult 到达",
  );

  return { trace, cleanup };
}

/**
 * 生命周期轨迹的本地归一：在通用 normalizeTrace 之外，把信任 hash 替换成固定标记。
 *
 * 为什么不能逐字比 hash：esbuild 成功产物头部带一行源文件相对路径注释
 * （`// ../../../../<tmp>/.../index.ts`），两个独立临时工作区的这行必然不同，
 * sha256 随之漂移——这是构建器的路径嵌入，不是载体导线变形。事件名、顺序、
 * requestId、枚举字段与其余载荷仍然逐字相等，导线等价性的断言力不受影响。
 */
const HASH_MARKER = "@artifact-hash";
function normalizeLifecycleTrace(events: Trace["events"]): unknown {
  const normalized = normalizeTrace(events) as Array<{
    event: string;
    payload: Record<string, unknown>;
  }>;
  for (const frame of normalized) {
    if (frame.event === "permissionRequested") {
      frame.payload.hash = HASH_MARKER;
    }
  }
  return normalized;
}

describe("v2 双载体符合性 · β3 插件生命周期四指令", () => {
  it("两载体归一化轨迹逐事件相等，事件序与载荷形状满足契约", async () => {
    const runs = new Map<CarrierKind, Awaited<ReturnType<typeof runLifecycleScenario>>>();
    try {
      for (const kind of ["inprocess", "httpws"] as CarrierKind[]) {
        runs.set(kind, await runLifecycleScenario(kind));
      }

      const expectedOrder = [
        "pluginBuildResult",
        "permissionRequested",
        "pluginLoaded",
        "materialsResult",
        "pluginUnloaded",
        "configResult",
      ];
      for (const [kind, run] of runs) {
        const names = run.trace.events.map((e) => e.event);
        expect(names, `${kind} 事件序`).toEqual(expectedOrder);
        assertClockDiscipline(run.trace.events);
      }

      // 跨载体逐事件比对：requestId/perm 序号全部确定性产生；墙钟走通用归一，
      // 信任 hash 走上面的定点归一（esbuild 路径注释导致跨工作区天然不等）。
      const inprocessTrace = normalizeLifecycleTrace(runs.get("inprocess")!.trace.events);
      const httpwsTrace = normalizeLifecycleTrace(runs.get("httpws")!.trace.events);
      expect(httpwsTrace).toEqual(inprocessTrace);
    } finally {
      for (const run of runs.values()) await run.cleanup();
    }
  });

  it("逐字段断言：host-only 构建无 client 半，信任问句带 64 位 hash，namespaces 回程可查", async () => {
    const run = await runLifecycleScenario("inprocess");
    try {
      const { trace } = run;

      const buildResult = trace.payloadOf("pluginBuildResult") as {
        requestId: string;
        name: string;
        ok: boolean;
        diagnostics: unknown[];
        targets: Array<"host" | "client">;
        bundleBytes?: { host: number; client?: number };
      };
      expect(buildResult.requestId).toBe("life-build-1");
      expect(buildResult.name).toBe(PLUGIN_NAME);
      expect(buildResult.ok).toBe(true);
      expect(buildResult.diagnostics).toEqual([]);
      // host-only 插件：targets 只有 host，bundleBytes 也不该出现 client 字段。
      expect(buildResult.targets).toEqual(["host"]);
      expect(buildResult.bundleBytes?.host).toBeGreaterThan(0);
      expect(buildResult.bundleBytes?.client).toBeUndefined();

      const ask = trace.payloadOf("permissionRequested") as {
        kind: string;
        plugin: string;
        hash: string;
        requestId: string;
      };
      expect(ask.kind).toBe("plugin_trust");
      expect(ask.plugin).toBe(PLUGIN_NAME);
      // 信任 hash 是 sha256 hex：64 位，跨载体轨迹相等也依赖它的字节稳定性。
      expect(ask.hash).toMatch(/^[0-9a-f]{64}$/);
      // 网关配对 id 形态：perm-N，双载体各自从 1 起编，字面量也能逐事件相等。
      expect(ask.requestId).toMatch(/^perm-\d+$/);

      const loaded = trace.payloadOf("pluginLoaded") as {
        name: string;
        ref: string;
        client?: unknown;
      };
      expect(loaded).toEqual({ name: PLUGIN_NAME, ref: `file:${PLUGIN_NAME}` });
      expect(loaded.client).toBeUndefined();

      const unloaded = trace.payloadOf("pluginUnloaded") as { name: string; ref: string };
      expect(unloaded).toEqual({ name: PLUGIN_NAME, ref: `file:${PLUGIN_NAME}` });

      const configResult = trace.payloadOf("configResult") as {
        requestId: string;
        values: Record<string, unknown>;
        namespaces?: string[];
      };
      expect(configResult.requestId).toBe("life-cfg-1");
      expect(configResult.values).toEqual({});
      expect(configResult.namespaces).toContain("observability");
    } finally {
      await run.cleanup();
    }
  });
});

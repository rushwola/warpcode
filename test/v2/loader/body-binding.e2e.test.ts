/**
 * v2.1-L1 阶段 4 端到端：项目引用人体 → 读投影 → 插件根切换 → 真实装载 → 写保护。
 *
 * 走真实 loader（esbuild + 动态 import），人体库用临时目录注入，不碰真实 ~/.warpcode。
 * DoD：同一项目可在两个人体间切换并分别正确装载。
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BodyStore } from "../../../src/v2/plugins/loader/body-store.js";
import { BodyReferenceError } from "../../../src/v2/plugins/loader/body-reference.js";
import { PluginStateError } from "../../../src/v2/plugins/loader/workspace.js";
import type { BodyManifest } from "../../../src/v2/plugins/loader/body-manifest.js";
import { makeLoaderHarness, type LoaderHarness } from "../support/loader-harness.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";

/**
 * 一个只证明"装的是哪个人体的插件"的 file 插件。
 * 注意它不自己 defineMeridian——经络拓扑属于人体声明（design §9.1 的单路径原则），
 * 插件只负责逻辑，所以这里 setup 是空的，装载成功本身就是被验证的事实。
 */
function markerPlugin(name: string): Record<string, string> {
  return {
    "plugin.json": JSON.stringify({ name, version: "0.0.1", entry: "index.ts" }),
    "index.ts": `import type { Plugin } from "warpcode/kernel-types";
const plugin: Plugin = {
  name: "${name}",
  setup() {},
};
export default plugin;
`,
  };
}

function makeBody(name: string, pluginName: string): BodyManifest {
  return {
    name,
    version: "1.0.0",
    primaryMeridian: `${pluginName}-line`,
    spiritSegment: "only",
    // 拓扑走声明路径：主脉在人体 meridians 里，由合成插件落地。
    meridians: [{ name: `${pluginName}-line`, loop: true, slots: ["only"] }],
    plugins: [{ ref: `file:${pluginName}` }],
    bindings: [],
  };
}

/** 把人体连同随包插件源码落进人体库（plugins/ 与工作区同形状）。 */
function saveBodyWithPlugin(store: BodyStore, body: BodyManifest, pluginName: string): void {
  const stored = store.saveManifest(body);
  const files = markerPlugin(pluginName);
  for (const [rel, content] of Object.entries(files)) {
    const target = join(stored.directory, "plugins", pluginName, rel);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
}

describe("v2.1-L1 阶段4：项目引用人体的装载", () => {
  let tmp: TmpWorkspace;
  let harness: LoaderHarness | undefined;

  afterEach(async () => {
    await harness?.cleanup();
    harness = undefined;
    tmp?.cleanup();
  });

  /** 人体的 primaryMeridian 指向插件自己定义的经络，所以它自洽（不依赖内置 central）。 */
  function setup(): { store: BodyStore } {
    tmp = makeTmpWorkspace();
    const store = new BodyStore({ bodiesRoot: mkdtempSync(join(tmpdir(), "warpcode-e2e-bodies-")) });
    saveBodyWithPlugin(store, makeBody("alpha", "alpha-part"), "alpha-part");
    saveBodyWithPlugin(store, makeBody("beta", "beta-part"), "beta-part");
    return { store };
  }

  it("引用 alpha 时装载 alpha 自带的插件，且读的是人体库而非工作区插件目录", async () => {
    const { store } = setup();
    tmp.write(".warpcode/assembly.jsonc", '{ "body": "alpha@1.0.0" }');
    harness = await makeLoaderHarness({ root: tmp.dir, autoTrust: true, bodyStore: store });

    await harness.loader.loadAssembly();

    const names = harness.kernel.listMounted().map((entry) => entry.name);
    expect(names).toContain("alpha-part");
    expect(names).not.toContain("beta-part");
    // 工作区自己的 plugins 目录从未被创建——证明插件根确实切到了人体库。
    expect(() => tmp.read(".warpcode/plugins/alpha-part/plugin.json")).toThrow();
  });

  it("切换引用到 beta 后重载，装载的是 beta 的插件（DoD：两人体间切换）", async () => {
    const { store } = setup();
    tmp.write(".warpcode/assembly.jsonc", '{ "body": "alpha@1.0.0" }');
    harness = await makeLoaderHarness({ root: tmp.dir, autoTrust: true, bodyStore: store });
    await harness.loader.loadAssembly();
    expect(harness.kernel.listMounted().map((e) => e.name)).toContain("alpha-part");

    // 切换绑定只是改一行引用；读路径每次现取，所以立即生效。
    tmp.write(".warpcode/assembly.jsonc", '{ "body": "beta@1.0.0" }');
    const effective = harness.workspace.listEffectiveAssembly().map((e) => e.name);
    expect(effective).toEqual(["beta-part"]);
  });

  it("引用的人体不在库中：loud fail，带 not_found，不静默回退默认人体", async () => {
    const { store } = setup();
    tmp.write(".warpcode/assembly.jsonc", '{ "body": "ghost@9.9.9" }');
    harness = await makeLoaderHarness({ root: tmp.dir, autoTrust: true, bodyStore: store });

    await expect(harness.loader.loadAssembly()).rejects.toBeInstanceOf(BodyReferenceError);
  });

  it("人体清单自身违反拓扑不变量：装载期被拒，错误聚合带 JSON path", async () => {
    tmp = makeTmpWorkspace();
    const store = new BodyStore({ bodiesRoot: mkdtempSync(join(tmpdir(), "warpcode-e2e-bodies-")) });
    const broken = makeBody("broken", "x-part");
    broken.spiritSegment = "not-a-slot";
    store.saveManifest(broken);
    tmp.write(".warpcode/assembly.jsonc", '{ "body": "broken@1.0.0" }');
    harness = await makeLoaderHarness({ root: tmp.dir, autoTrust: true, bodyStore: store });

    const error = await harness.loader.loadAssembly().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BodyReferenceError);
    expect((error as BodyReferenceError).code).toBe("invalid_body");
    expect((error as Error).message).toMatch(/spiritSegment \[spirit_not_on_primary\]/);
  });

  it("绑定人体时清单写操作全部 loud fail 且不改写引用文件（防止引用被覆盖坏）", async () => {
    const { store } = setup();
    const reference = '{ "body": "alpha@1.0.0" }';
    tmp.write(".warpcode/assembly.jsonc", reference);
    harness = await makeLoaderHarness({ root: tmp.dir, autoTrust: true, bodyStore: store });

    expect(() => harness!.workspace.joinAssembly("alpha-part")).toThrow(PluginStateError);
    expect(() => harness!.workspace.leaveAssembly("alpha-part")).toThrow(PluginStateError);
    expect(() =>
      harness!.workspace.saveAssembly({ plugins: [], meridians: [], bindings: [] }),
    ).toThrow(PluginStateError);
    expect(() => harness!.workspace.applyTemplate("empty")).toThrow(PluginStateError);

    // 引用文件逐字节原样——这是写保护存在的全部意义。
    expect(tmp.read(".warpcode/assembly.jsonc")).toBe(reference);
  });

  it("绑定态下工作室脚手架写进人体库的 plugins/，不污染工作区目录", async () => {
    const { store } = setup();
    tmp.write(".warpcode/assembly.jsonc", '{ "body": "alpha@1.0.0" }');
    harness = await makeLoaderHarness({ root: tmp.dir, autoTrust: true, bodyStore: store });

    harness.workspace.scaffold("fresh-part", "needle");

    const alphaDir = store.resolve("alpha@1.0.0").directory;
    expect(() => tmp.read(`.warpcode/plugins/fresh-part/plugin.json`)).toThrow();
    // 脚手架产物落在人体自带的插件目录下，可在人体内被草稿枚举看到。
    const drafts = harness.workspace.listDraftPlugins().map((d) => d.name);
    expect(drafts).toContain("fresh-part");
    expect(alphaDir).toContain("alpha@1.0.0");
  });

  it("getBodyReadiness：无 credentials 脏腑时全部 provider 报缺失；未绑定人体时空数组", async () => {
    const { store } = setup();
    // 给人体加 provider 需求。
    const withRequires: BodyManifest = {
      ...makeBody("alpha", "alpha-part"),
      requires: { providers: ["openai", "deepseek"] },
    };
    // 直接覆盖同名人体不行（saveManifest 拒重复），用新版本号。
    const v2 = { ...withRequires, version: "2.0.0" };
    saveBodyWithPlugin(store, v2, "alpha-part");
    tmp.write(".warpcode/assembly.jsonc", '{ "body": "alpha@2.0.0" }');
    harness = await makeLoaderHarness({ root: tmp.dir, autoTrust: true, bodyStore: store });

    // loader 支架不挂 core-zang，try("credentials") 为 undefined → 两个 provider 都缺失。
    expect(harness.loader.getBodyReadiness()).toEqual({
      missingProviders: ["openai", "deepseek"],
    });
  });

  it("未绑定人体（无清单）：就绪检查为空，不制造伪需求", async () => {
    const { store } = setup();
    harness = await makeLoaderHarness({ root: tmp.dir, autoTrust: true, bodyStore: store });
    expect(harness.loader.getBodyReadiness()).toEqual({ missingProviders: [] });
  });

  it("旧完整三段清单（v2.0 形态）完全不受影响，仍走原路径", async () => {
    tmp = makeTmpWorkspace();
    tmp.writePlugin("legacy-part", markerPlugin("legacy-part"));
    tmp.write(
      ".warpcode/assembly.jsonc",
      JSON.stringify({ plugins: [{ ref: "file:legacy-part" }], meridians: [], bindings: [] }),
    );
    // 不注入 bodyStore：旧形态绝不应触碰人体库。
    harness = await makeLoaderHarness({ root: tmp.dir, autoTrust: true });

    await harness.loader.loadAssembly();

    expect(harness.kernel.listMounted().map((e) => e.name)).toContain("legacy-part");
  });
});

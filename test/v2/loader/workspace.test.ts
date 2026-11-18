/**
 * β3 pluginWorkspace 脏腑测试：脚手架两模板、文件 CRUD 周期、写面白名单与形状校验、
 * 1 MiB 上限、removePlugin 的挂载态保护与 trust.json 保留、client 构件查询，
 * 以及"脚手架 → 不重启直接 mount"的 β3 主路径端到端。
 *
 * 所有用例经 makeLoaderHarness 取 workspace：service key 注册本身也在测试范围内，
 * 与生产（createV2Runtime → loader 插件 setup）同构。
 */
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser";

import type { PermissionResponse } from "../../../src/v2/contract/commands.js";
import {
  OK_CLIENT_PLUGIN_FILES,
  OK_PLUGIN_FILES,
  centralStubPlugin,
  makeLoaderHarness,
  type LoaderHarness,
} from "../support/loader-harness.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";
import {
  MAX_PLUGIN_FILE_BYTES,
  PluginExistsError,
  PluginFileShapeError,
  PluginNotFoundError,
  PluginPayloadTooLargeError,
  PluginStateError,
} from "../../../src/v2/plugins/loader/workspace.js";
import { PathEscapeError } from "../../../src/v2/plugins/loader/plugin-paths.js";
import { DEFAULT_ASSEMBLY_REFS } from "../../../src/v2/plugins/loader/index.js";
import type { Plugin } from "../../../src/v2/kernel/index.js";

const HASH_64 = /^[0-9a-f]{64}$/;

function writeAssembly(tmp: TmpWorkspace, plugins: unknown[]): void {
  tmp.write(".warpcode/assembly.jsonc", JSON.stringify({ plugins }, null, 2));
}

/** 与 mount-unmount.test.ts 同型的应答入队助手（响应队列是支架私有字段）。 */
function enqueue(harness: LoaderHarness, response: PermissionResponse): void {
  const gate = harness.permission as unknown as { responses: PermissionResponse[] };
  gate.responses.push(response);
}

function builtinsWithCentral(): Map<string, () => Promise<Plugin>> {
  return new Map([["builtin:base-stub", async () => centralStubPlugin()]]);
}

/** 取同步抛出的错误名（workspace 七方法全同步），比 toThrow 只能匹配消息文本更精确。 */
function thrownNameOf(action: () => unknown): string {
  try {
    action();
    throw new Error("本应抛错的动作正常返回了");
  } catch (error) {
    return (error as Error).name;
  }
}

describe("v2 pluginWorkspace 脚手架", () => {
  it("needle：只落盘两文件、不碰装配清单（β4.0 创作/编排分离）", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const harness = await makeLoaderHarness({ root: tmp.dir });
      const result = harness.workspace.scaffold("my-needle", "needle");

      expect(result.template).toBe("needle");
      expect(result.files).toEqual(["index.ts", "plugin.json"]);
      expect(existsSync(tmp.path(".warpcode", "plugins", "my-needle", "index.ts"))).toBe(true);

      const manifest = JSON.parse(
        tmp.read(join(".warpcode", "plugins", "my-needle", "plugin.json")),
      ) as { name: string; clientEntry?: string };
      expect(manifest.name).toBe("my-needle");
      expect(manifest.clientEntry).toBeUndefined();

      // β4.0：scaffold 是纯创作，assembly.jsonc 不应被创建。
      expect(existsSync(tmp.path(".warpcode", "assembly.jsonc"))).toBe(false);
      // 草稿扫描能发现它，且标记为未登记。
      const drafts = harness.workspace.listDraftPlugins();
      expect(drafts.map((d) => d.name)).toContain("my-needle");
      expect(drafts.find((d) => d.name === "my-needle")?.listed).toBe(false);

      // 显式「加入装配」后清单才诞生且只含新条目。
      harness.workspace.joinAssembly("my-needle");
      const assembly = tmp.read(join(".warpcode", "assembly.jsonc"));
      expect(assembly).toContain("file:my-needle");
      expect(JSON.parse(assembly).plugins).toHaveLength(1);
      expect(harness.workspace.listDraftPlugins().find((d) => d.name === "my-needle")?.listed).toBe(true);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("needle-client：四文件且 plugin.json 带 clientEntry，host 教学注释随模板落盘", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const harness = await makeLoaderHarness({ root: tmp.dir });
      const result = harness.workspace.scaffold("ui-needle", "needle-client");

      expect(result.files.sort()).toEqual([
        "client/bridge.ts",
        "client/index.tsx",
        "client/styles.css",
        "index.ts",
        "plugin.json",
      ]);
      const manifest = JSON.parse(
        tmp.read(join(".warpcode", "plugins", "ui-needle", "plugin.json")),
      ) as { clientEntry: string };
      expect(manifest.clientEntry).toBe("client/index.tsx");
      // 教学注释是模板的产品价值之一，断言关键锚点确实写进了源码。
      expect(tmp.read(join(".warpcode", "plugins", "ui-needle", "index.ts"))).toContain(
        "before:mou",
      );
      const bridgeSource = tmp.read(
        join(".warpcode", "plugins", "ui-needle", "client", "bridge.ts"),
      );
      // 形状标记：模板副本与宿主 bridge-protocol.ts 的协议 v1 帧类型必须同名同标签，
      // 漂移会让这里先红，避免多插件复制副本后协议升级出现静默分叉。
      expect(bridgeSource).toContain("UI_BRIDGE_PROTOCOL = 1");
      for (const tag of [
        "warpcode:ready",
        "warpcode:hello",
        "warpcode:subscribe",
        "warpcode:command",
        "warpcode:event",
        "warpcode:command-result",
      ]) {
        expect(bridgeSource).toContain(tag);
      }
      // 自包含纪律：模板零导入语句，唯一通路是 window.parent.postMessage。
      expect(bridgeSource).not.toMatch(/^\s*import\s/m);
      expect(bridgeSource).toContain("window.parent.postMessage");
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("joinAssembly 追加到带注释的既有清单：AST 编辑保注释，旧条目与新条目共存", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.write(
        ".warpcode/assembly.jsonc",
        `{
  // 装配顺序即 mount 顺序，别手乱调
  "plugins": [{ "ref": "builtin:base-stub" }]
}
`,
      );
      const harness = await makeLoaderHarness({ root: tmp.dir });
      harness.workspace.scaffold("second-needle", "needle");

      // scaffold 不动清单；joinAssembly 才追加且保留注释。
      harness.workspace.joinAssembly("second-needle");
      const raw = tmp.read(".warpcode/assembly.jsonc");
      expect(raw).toContain("装配顺序即 mount 顺序");
      // 带注释文件不能用 JSON.parse：jsonc-parser 与生产解析器同源。
      const parsed = parseJsonc(raw) as { plugins: Array<{ ref: string }> };
      expect(parsed.plugins.map((entry) => entry.ref)).toEqual([
        "builtin:base-stub",
        "file:second-needle",
      ]);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("joinAssembly 对已登记插件幂等，不重复追加", async () => {
    const tmp = makeTmpWorkspace();
    try {
      writeAssembly(tmp, [{ ref: "file:ghost-needle" }]);
      // 补齐磁盘目录，让 join 的目录存在性检查通过。
      tmp.writePlugin("ghost-needle", { "plugin.json": JSON.stringify({ name: "ghost-needle" }), "index.ts": "export default { name: 'ghost-needle', setup() {} };" });
      const harness = await makeLoaderHarness({ root: tmp.dir });

      harness.workspace.joinAssembly("ghost-needle");
      const parsed = JSON.parse(tmp.read(".warpcode/assembly.jsonc")) as {
        plugins: unknown[];
      };
      expect(parsed.plugins).toHaveLength(1);

      // leaveAssembly 只删清单条目、保留磁盘目录，插件回到草稿分组。
      harness.workspace.leaveAssembly("ghost-needle");
      expect(existsSync(tmp.path(".warpcode", "plugins", "ghost-needle", "plugin.json"))).toBe(true);
      expect(JSON.parse(tmp.read(".warpcode/assembly.jsonc")).plugins).toHaveLength(0);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("同名目录已存在拒绝覆盖；未知模板与非法名字按形状错误/普通错误拒绝", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      const harness = await makeLoaderHarness({ root: tmp.dir });

      expect(thrownNameOf(() => harness.workspace.scaffold("ok-plugin", "needle"))).toBe(
        PluginExistsError.name,
      );
      expect(thrownNameOf(() => harness.workspace.scaffold("fresh-one", "vue-template"))).toBe(
        PluginFileShapeError.name,
      );

      // 名字白名单由 manifest 纯函数负责，脏腑边界包成形状错误（路由映 400），消息保留原文案。
      expect(thrownNameOf(() => harness.workspace.scaffold("../escape", "needle"))).toBe(
        PluginFileShapeError.name,
      );
      expect(() => harness.workspace.scaffold("../escape", "needle")).toThrow(/插件名/);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("v2 pluginWorkspace 文件 CRUD", () => {
  it("listFiles 给出排序树：目录节点带斜杠零字节，文件节点带字节数与 mtime", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-client-plugin", OK_CLIENT_PLUGIN_FILES);
      const harness = await makeLoaderHarness({ root: tmp.dir });

      const nodes = harness.workspace.listFiles("ok-client-plugin");

      const directory = nodes.find((node) => node.path === "client/");
      expect(directory).toMatchObject({ type: "directory", bytes: 0, mtimeMs: 0 });
      const files = nodes.filter((node) => node.type === "file").map((node) => node.path);
      expect(files).toEqual(["client/greet.ts", "client/index.tsx", "index.ts", "plugin.json"]);
      for (const file of nodes.filter((node) => node.type === "file")) {
        expect(file.bytes).toBeGreaterThan(0);
        expect(file.mtimeMs).toBeGreaterThan(0);
      }
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("readFile 回读内容与 mtime；writeFile 自动建父目录、回字节数并可覆盖", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      const harness = await makeLoaderHarness({ root: tmp.dir });

      const first = harness.workspace.writeFile("ok-plugin", "notes/dev/log.md", "# 标题\n");
      expect(first.bytes).toBe(Buffer.byteLength("# 标题\n", "utf8"));
      const read = harness.workspace.readFile("ok-plugin", "notes/dev/log.md");
      expect(read.content).toBe("# 标题\n");
      expect(read.mtimeMs).toBeGreaterThan(0);

      const overwrite = harness.workspace.writeFile("ok-plugin", "notes/dev/log.md", "# 新标题\n");
      expect(overwrite.bytes).toBe(Buffer.byteLength("# 新标题\n", "utf8"));
      expect(harness.workspace.readFile("ok-plugin", "notes/dev/log.md").content).toBe("# 新标题\n");
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("deleteFile 删除单文件；plugin.json 受保护，缺文件按未知名错误", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      const harness = await makeLoaderHarness({ root: tmp.dir });

      harness.workspace.deleteFile("ok-plugin", "index.ts");
      expect(
        existsSync(tmp.path(".warpcode", "plugins", "ok-plugin", "index.ts")),
      ).toBe(false);

      expect(thrownNameOf(() => harness.workspace.deleteFile("ok-plugin", "plugin.json"))).toBe(
        PluginFileShapeError.name,
      );
      expect(thrownNameOf(() => harness.workspace.deleteFile("ok-plugin", "missing.ts"))).toBe(
        PluginNotFoundError.name,
      );
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("插件不存在：列树/读文件/构件查询统一 PluginNotFoundError", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const harness = await makeLoaderHarness({ root: tmp.dir });
      expect(thrownNameOf(() => harness.workspace.listFiles("nobody"))).toBe(
        PluginNotFoundError.name,
      );
      expect(thrownNameOf(() => harness.workspace.readFile("nobody", "plugin.json"))).toBe(
        PluginNotFoundError.name,
      );
      expect(thrownNameOf(() => harness.workspace.getClientArtifact("nobody"))).toBe(
        PluginNotFoundError.name,
      );
      // 非法名字（白名单拒绝）与"合法名字但不存在"是两类错误：前者 400 形状错误。
      expect(thrownNameOf(() => harness.workspace.listFiles("../escape"))).toBe(
        PluginFileShapeError.name,
      );
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("v2 pluginWorkspace 写面形状与白名单", () => {
  it("plugin.json 专通道：坏 JSON 与名字不一致都拒绝且不落盘", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      const harness = await makeLoaderHarness({ root: tmp.dir });
      const original = tmp.read(join(".warpcode", "plugins", "ok-plugin", "plugin.json"));

      expect(
        thrownNameOf(() =>
          harness.workspace.writeFile("ok-plugin", "plugin.json", "{ 坏 json"),
        ),
      ).toBe(PluginFileShapeError.name);

      expect(
        thrownNameOf(() =>
          harness.workspace.writeFile(
            "ok-plugin",
            "plugin.json",
            JSON.stringify({ name: "other-name" }),
          ),
        ),
      ).toBe(PluginFileShapeError.name);

      // 两次拒绝后磁盘内容保持原样。
      expect(tmp.read(join(".warpcode", "plugins", "ok-plugin", "plugin.json"))).toBe(original);

      // 合法清单（同名）放行。
      const valid = JSON.stringify({ name: "ok-plugin", version: "9.9.9" }, null, 2);
      harness.workspace.writeFile("ok-plugin", "plugin.json", valid);
      expect(tmp.read(join(".warpcode", "plugins", "ok-plugin", "plugin.json"))).toBe(valid);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("通用写面：扩展名白名单、点开头路径与穿越尝试统一 PathEscapeError", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      const harness = await makeLoaderHarness({ root: tmp.dir });

      const rejected = [
        "script.js", // 白名单外扩展名
        "noext", // 无扩展名
        ".env", // 点开头隐文件
        "nested/.gitignore", // 目录段点开头
        "../escape.ts", // 父目录穿越
        "sub/../../escape.ts",
      ];
      for (const rel of rejected) {
        expect(thrownNameOf(() => harness.workspace.writeFile("ok-plugin", rel, "x"))).toBe(
          PathEscapeError.name,
        );
      }
      // 读面穿越同样在两层锁定的内层被拦。
      expect(
        thrownNameOf(() => harness.workspace.readFile("ok-plugin", "../../etc/passwd")),
      ).toBe(PathEscapeError.name);

      // 白名单内类型正常落盘。
      for (const rel of ["a.ts", "b.tsx", "c.css", "d.md", "dir/e.json"]) {
        expect(harness.workspace.writeFile("ok-plugin", rel, "ok").bytes).toBe(2);
      }
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("1 MiB 上限：恰好 1 MiB 放行，超 1 字节拒绝且不写盘", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      const harness = await makeLoaderHarness({ root: tmp.dir });
      const target = tmp.path(".warpcode", "plugins", "ok-plugin", "big.ts");

      harness.workspace.writeFile("ok-plugin", "big.ts", "a".repeat(MAX_PLUGIN_FILE_BYTES));
      expect(existsSync(target)).toBe(true);

      expect(
        thrownNameOf(() =>
          harness.workspace.writeFile(
            "ok-plugin",
            "bigger.ts",
            "a".repeat(MAX_PLUGIN_FILE_BYTES + 1),
          ),
        ),
      ).toBe(PluginPayloadTooLargeError.name);
      expect(
        existsSync(tmp.path(".warpcode", "plugins", "ok-plugin", "bigger.ts")),
      ).toBe(false);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("v2 pluginWorkspace removePlugin 与信任记录", () => {
  it("挂载态删除 409：先 unmount 才允许整目录删除，清单条目同步移除", async () => {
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
      expect(harness.kernel.listMounted().some((m) => m.name === "ok-plugin")).toBe(true);

      expect(thrownNameOf(() => harness.workspace.removePlugin("ok-plugin"))).toBe(
        PluginStateError.name,
      );
      // 被拒绝后目录仍在。
      expect(existsSync(tmp.path(".warpcode", "plugins", "ok-plugin"))).toBe(true);

      await harness.loader.unmount("ok-plugin");
      expect(harness.workspace.removePlugin("ok-plugin")).toEqual({ ok: true });
      expect(existsSync(tmp.path(".warpcode", "plugins", "ok-plugin"))).toBe(false);

      const assembly = JSON.parse(tmp.read(".warpcode/assembly.jsonc")) as {
        plugins: Array<{ ref: string }>;
      };
      expect(assembly.plugins.map((entry) => entry.ref)).toEqual(["builtin:base-stub"]);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("trust.json 刻意保留：allow-always 记录在删插件后仍可被新 gate 读到", async () => {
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
      await harness.loader.loadAssembly();

      enqueue(harness, "allow-always");
      await harness.loader.mount("ok-plugin");
      const trustFile = tmp.path(".warpcode", "plugins", "trust.json");
      expect(existsSync(trustFile)).toBe(true);
      const before = JSON.parse(readFileSync(trustFile, "utf8")) as Record<string, unknown>;
      expect(before["ok-plugin"]).toBeDefined();

      await harness.loader.unmount("ok-plugin");
      harness.workspace.removePlugin("ok-plugin");

      // 安全论证：记录绑 hash，目录消失后自然不再命中；删记录没有安全收益，只多一条写路径。
      const after = JSON.parse(readFileSync(trustFile, "utf8")) as Record<string, unknown>;
      expect(after["ok-plugin"]).toEqual(before["ok-plugin"]);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("删除不存在的插件按 PluginNotFoundError；删条目时清单注释保留", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      tmp.write(
        ".warpcode/assembly.jsonc",
        `{
  // 保留我
  "plugins": [{ "ref": "file:ok-plugin" }]
}
`,
      );
      const harness = await makeLoaderHarness({ root: tmp.dir, autoTrust: true });

      expect(thrownNameOf(() => harness.workspace.removePlugin("ghost"))).toBe(
        PluginNotFoundError.name,
      );

      harness.workspace.removePlugin("ok-plugin");
      const raw = tmp.read(".warpcode/assembly.jsonc");
      expect(raw).toContain("保留我");
      expect((parseJsonc(raw) as { plugins: unknown[] }).plugins).toHaveLength(0);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("v2 pluginWorkspace getClientArtifact", () => {
  it("未构建过 client 半（含 host-only）返回 undefined", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      const harness = await makeLoaderHarness({ root: tmp.dir });

      expect(harness.workspace.getClientArtifact("ok-plugin")).toBeUndefined();

      // host-only 即便构建过，也没有 -client- 产物可查。
      await harness.loader.checkBuild("ok-plugin", "req-host-only");
      expect(harness.workspace.getClientArtifact("ok-plugin")).toBeUndefined();
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("双半构建后命中最新 client 产物，回程带绝对路径与联合 hash", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.writePlugin("ok-client-plugin", OK_CLIENT_PLUGIN_FILES);
      const harness = await makeLoaderHarness({ root: tmp.dir });

      await harness.loader.checkBuild("ok-client-plugin", "req-first");

      // outfile 名取入口 mtime：抬升 client 入口 mtime 后再构建，才会留下第二代产物。
      const clientEntry = tmp.path(
        ".warpcode",
        "plugins",
        "ok-client-plugin",
        "client",
        "index.tsx",
      );
      const later = new Date(Date.now() + 10_000);
      utimesSync(clientEntry, later, later);
      await harness.loader.checkBuild("ok-client-plugin", "req-second");

      const cacheDir = tmp.path("node_modules", ".cache", "warpcode-plugins");
      // 精确锚点：host 产物也叫 ok-client-plugin-<mtime>.mjs，includes 会误收，
      // 必须用 -client- 中缀 + mtime 后缀的完整形状区分两半。
      const clientBundlePattern = /^ok-client-plugin-client-\d+\.mjs$/;
      const clientBundles = readdirSync(cacheDir).filter((file) =>
        clientBundlePattern.test(file),
      );
      expect(clientBundles).toHaveLength(2);

      const artifact = harness.workspace.getClientArtifact("ok-client-plugin");
      expect(artifact).toBeDefined();
      expect(existsSync(artifact!.absolutePath)).toBe(true);
      expect(artifact!.absolutePath.startsWith(cacheDir)).toBe(true);
      expect(/ok-client-plugin-client-\d+\.mjs$/.test(artifact!.absolutePath)).toBe(true);
      expect(HASH_64.test(artifact!.artifactHash)).toBe(true);

      // "最新"语义：返回 mtime 文件名最大的那个，而不是目录里按字典序的第一个。
      const mtimeOf = (file: string): number =>
        Number((file.match(/(\d+)\.mjs$/) ?? ["0", "0"])[1]);
      const newest = clientBundles
        .map((file) => join(cacheDir, file))
        .sort((a, b) => mtimeOf(a) - mtimeOf(b))
        .at(-1);
      expect(artifact!.absolutePath).toBe(newest);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("v2 pluginWorkspace 工作室主路径端到端", () => {
  it("脚手架产物不重启即可 mount：append 清单 → loader.mount → 内核可见", async () => {
    const tmp = makeTmpWorkspace();
    try {
      // 预置 central 定义者（模板针要扎 central），并带注释验证整条链保注释。
      tmp.write(
        ".warpcode/assembly.jsonc",
        `{
  // 人体装配单
  "plugins": [{ "ref": "builtin:base-stub" }]
}
`,
      );
      const harness = await makeLoaderHarness({
        root: tmp.dir,
        builtins: builtinsWithCentral(),
        autoTrust: true,
      });
      await harness.loader.loadAssembly();

      const scaffolded = harness.workspace.scaffold("studio-needle", "needle");
      expect(scaffolded.files).toContain("index.ts");

      // β4.0：scaffold 只创作，未登记前 mount 被 PluginNotListedError 拒绝。
      await expect(harness.loader.mount("studio-needle")).rejects.toThrow(/未登记/);
      // 显式「加入装配」后，不重启进程、不经过 loadAssembly，直接 mount。
      harness.workspace.joinAssembly("studio-needle");
      await harness.loader.mount("studio-needle");
      expect(harness.kernel.listMounted().some((m) => m.name === "studio-needle")).toBe(true);

      // 卸载并删除后，清单回到只剩 base-stub，注释仍在。
      await harness.loader.unmount("studio-needle");
      harness.workspace.removePlugin("studio-needle");
      const raw = tmp.read(".warpcode/assembly.jsonc");
      expect(raw).toContain("人体装配单");
      expect(parseJsonc(raw).plugins).toEqual([{ ref: "builtin:base-stub" }]);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("v2 pluginWorkspace listAssembly 装配名录（偏差 5）", () => {
  it("清单文件缺失时返回空数组，不抛错", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const harness = await makeLoaderHarness({ root: tmp.dir });
      expect(harness.workspace.listAssembly()).toEqual([]);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("逐条解析 ref 来源与名字，enabled 缺省为 true、显式 false 保留", async () => {
    const tmp = makeTmpWorkspace();
    try {
      writeAssembly(tmp, [
        { ref: "builtin:base-stub" },
        { ref: "file:ok-plugin" },
        { ref: "file:sleeping", enabled: false },
      ]);
      const harness = await makeLoaderHarness({ root: tmp.dir });

      expect(harness.workspace.listAssembly()).toEqual([
        { ref: "builtin:base-stub", kind: "builtin", name: "base-stub", enabled: true },
        { ref: "file:ok-plugin", kind: "file", name: "ok-plugin", enabled: true },
        { ref: "file:sleeping", kind: "file", name: "sleeping", enabled: false },
      ]);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("名录是只读清单视图：与内核挂载态无关，未挂载条目同样可见", async () => {
    const tmp = makeTmpWorkspace();
    try {
      // 只建目录与清单，不跑 loadAssembly：名录来自文件而非描述符表。
      tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      writeAssembly(tmp, [{ ref: "file:ok-plugin", enabled: false }]);
      const harness = await makeLoaderHarness({ root: tmp.dir });

      // loader 自身是宿主级挂载，故只核对业务插件 ok-plugin 未挂载却仍在名录里。
      expect(harness.kernel.listMounted().some((m) => m.name === "ok-plugin")).toBe(false);
      expect(harness.workspace.listAssembly()).toEqual([
        { ref: "file:ok-plugin", kind: "file", name: "ok-plugin", enabled: false },
      ]);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("β4.0：scaffold 不入名录，joinAssembly 后包含、leaveAssembly 后消失", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const harness = await makeLoaderHarness({ root: tmp.dir });
      harness.workspace.scaffold("dir-needle", "needle");

      // 纯创作：裸名录仍为空，插件只在草稿扫描里。
      expect(harness.workspace.listAssembly()).toEqual([]);
      expect(harness.workspace.listDraftPlugins().map((d) => d.name)).toContain("dir-needle");

      // 显式加入装配后才进名录。
      harness.workspace.joinAssembly("dir-needle");
      expect(harness.workspace.listAssembly()).toEqual([
        { ref: "file:dir-needle", kind: "file", name: "dir-needle", enabled: true },
      ]);

      // leave 只移除清单条目、保留目录；removePlugin 才删目录。
      harness.workspace.leaveAssembly("dir-needle");
      expect(harness.workspace.listAssembly()).toEqual([]);
      expect(existsSync(tmp.path(".warpcode", "plugins", "dir-needle", "plugin.json"))).toBe(true);
      harness.workspace.removePlugin("dir-needle");
      expect(existsSync(tmp.path(".warpcode", "plugins", "dir-needle"))).toBe(false);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("清单语法错误时抛普通 Error（路由层映 500），消息不带磁盘绝对路径", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.write(".warpcode/assembly.jsonc", "{ 坏 JSON");
      const harness = await makeLoaderHarness({ root: tmp.dir });

      expect(() => harness.workspace.listAssembly()).toThrow(/装配清单 JSONC 语法错误/);
      try {
        harness.workspace.listAssembly();
      } catch (error) {
        expect((error as Error).name).toBe("Error");
        expect((error as Error).message).not.toContain(tmp.dir);
      }
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("v2 pluginWorkspace listEffectiveAssembly 有效装配（隐式默认人体显形）", () => {
  it("清单缺失：回退默认人体，每条 implicit=true 且与 DEFAULT_ASSEMBLY_REFS 同源", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const harness = await makeLoaderHarness({ root: tmp.dir });

      // 裸名录仍坚持磁盘真相：空就是空，两个方法的语义不能糊在一起。
      expect(harness.workspace.listAssembly()).toEqual([]);

      const effective = harness.workspace.listEffectiveAssembly();
      expect(effective).toHaveLength(DEFAULT_ASSEMBLY_REFS.length);
      expect(effective.every((entry) => entry.implicit === true)).toBe(true);
      expect(effective.map((entry) => entry.ref)).toEqual([...DEFAULT_ASSEMBLY_REFS]);
      expect(effective.every((entry) => entry.kind === "builtin")).toBe(true);
      expect(effective.every((entry) => entry.enabled)).toBe(true);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("β4.0：scaffold 不创建清单（implicit 默认人体保留），joinAssembly 后 implicit 消失", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const harness = await makeLoaderHarness({ root: tmp.dir });
      harness.workspace.scaffold("first-needle", "needle");

      // 纯创作不产生清单：有效视图仍是隐式默认人体（无清单回退）。
      expect(existsSync(tmp.path(".warpcode", "assembly.jsonc"))).toBe(false);

      // 显式加入装配后清单诞生，implicit 标记整体消失，有效视图与裸名录一致。
      harness.workspace.joinAssembly("first-needle");
      const effective = harness.workspace.listEffectiveAssembly();
      expect(effective).toEqual([
        {
          ref: "file:first-needle",
          kind: "file",
          name: "first-needle",
          enabled: true,
        },
      ]);
      // 关键纪律：清单一旦存在就没有"隐式"件，默认人体不再自动装配。
      expect(effective.some((entry) => entry.implicit === true)).toBe(false);
      expect(harness.workspace.listEffectiveAssembly()).toEqual(
        harness.workspace.listAssembly(),
      );
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("清单里显式登记的 builtin 条目不带 implicit——隐式性来自无清单，不来自 builtin 身份", async () => {
    const tmp = makeTmpWorkspace();
    try {
      writeAssembly(tmp, [{ ref: "builtin:base-stub" }, { ref: "file:explicit-needle" }]);
      const harness = await makeLoaderHarness({ root: tmp.dir });

      const effective = harness.workspace.listEffectiveAssembly();
      expect(effective).toEqual([
        { ref: "builtin:base-stub", kind: "builtin", name: "base-stub", enabled: true },
        {
          ref: "file:explicit-needle",
          kind: "file",
          name: "explicit-needle",
          enabled: true,
        },
      ]);
      expect(effective.every((entry) => entry.implicit === undefined)).toBe(true);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("β4 applyTemplate 装配模板", () => {
  it("empty 模板把清单重置为三段空数组；builtin-body 写回默认七件套", async () => {
    const tmp = makeTmpWorkspace();
    try {
      tmp.write(".warpcode/assembly.jsonc", JSON.stringify({
        plugins: [{ ref: "file:old" }],
        meridians: [{ name: "review", slots: ["gate"] }],
        bindings: [],
      }));
      const harness = await makeLoaderHarness({ root: tmp.dir });

      harness.workspace.applyTemplate("empty");
      const emptied = JSON.parse(tmp.read(".warpcode/assembly.jsonc")) as {
        plugins: unknown[];
        meridians: unknown[];
        bindings: unknown[];
      };
      expect(emptied.plugins).toEqual([]);
      expect(emptied.meridians).toEqual([]);
      expect(emptied.bindings).toEqual([]);

      harness.workspace.applyTemplate("builtin-body");
      const body = JSON.parse(tmp.read(".warpcode/assembly.jsonc")) as {
        plugins: Array<{ ref: string }>;
        meridians: unknown[];
        bindings: unknown[];
      };
      expect(body.plugins.map((p) => p.ref)).toEqual(DEFAULT_ASSEMBLY_REFS);
      expect(body.meridians).toEqual([]);
      expect(body.bindings).toEqual([]);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });

  it("未知模板按形状错误拒绝", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const harness = await makeLoaderHarness({ root: tmp.dir });
      expect(() => harness.workspace.applyTemplate("nope")).toThrow(/未知装配模板/);
      await harness.cleanup();
    } finally {
      tmp.cleanup();
    }
  });
});

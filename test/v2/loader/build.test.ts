/**
 * esbuild 构建器：产物形状、缓存破坏（mtime 文件名）、hash 绑定产物、
 * type-only 内核导入被擦除（grep 产物兜底）、构建失败不吞。
 */
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";
import {
  buildClientPlugin,
  buildPlugin,
  joinArtifactHash,
  normalizeBuildDiagnostics,
} from "../../../src/v2/plugins/loader/build.js";
import { getScaffoldTemplate } from "../../../src/v2/plugins/loader/templates.js";
import {
  BROKEN_PLUGIN_FILES,
  OK_CLIENT_PLUGIN_FILES,
  OK_PLUGIN_FILES,
} from "../support/loader-harness.js";
import { makeTmpWorkspace } from "../support/tmp-workspace.js";

const HASH_64 = /^[0-9a-f]{64}$/;

describe("v2 loader buildPlugin 打包", () => {
  it("合法插件：产出 .mjs 与 64 位 sha256，缓存目录自动创建", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      const cacheDir = tmp.path("cache");
      expect(existsSync(cacheDir)).toBe(false);

      const artifact = await buildPlugin({
        name: "ok-plugin",
        entry: join(pluginDir, "index.ts"),
        cacheDir,
      });

      expect(existsSync(artifact.outfile)).toBe(true);
      expect(artifact.outfile.endsWith(".mjs")).toBe(true);
      expect(basename(artifact.outfile).startsWith("ok-plugin-")).toBe(true);
      expect(HASH_64.test(artifact.artifactHash)).toBe(true);
    } finally {
      tmp.cleanup();
    }
  });

  it("产物自包含：type-only 的 warpcode/kernel-types 被擦除，无任何内核运行时导入", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      const artifact = await buildPlugin({
        name: "ok-plugin",
        entry: join(pluginDir, "index.ts"),
        cacheDir: tmp.path("cache"),
      });

      const code = readFileSync(artifact.outfile, "utf8");
      // stage §12.6 的 grep 断言：类型路径字符串不得出现在产物里。
      expect(code).not.toContain("warpcode/kernel-types");
      // 更实质的断言：不存在任何 warpcode 包说明符的运行时导入/require。
      // （不能裸查 "warpcode"——esbuild 会在产物头部注释源文件绝对路径，临时目录名里含该词。）
      expect(code).not.toMatch(/["']warpcode\//);
      expect(code).not.toMatch(/require\(["']warpcode/);
      // 插件逻辑仍在（setup 与穴道名被保留）。
      expect(code).toContain("before:mou");
      expect(code).toContain("setup");
    } finally {
      tmp.cleanup();
    }
  });

  it("同源重建：产物文件名与 hash 稳定（mtime 未变即缓存命中同一 URL）", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      const opts = { name: "ok-plugin", entry: join(pluginDir, "index.ts"), cacheDir: tmp.path("cache") };

      const first = await buildPlugin(opts);
      const second = await buildPlugin(opts);

      expect(second.outfile).toBe(first.outfile);
      expect(second.artifactHash).toBe(first.artifactHash);
    } finally {
      tmp.cleanup();
    }
  });

  it("入口变更 + mtime 前进：新文件名破坏 ESM 缓存，hash 随产物变化，旧文件保留", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("ok-plugin", OK_PLUGIN_FILES);
      const entry = join(pluginDir, "index.ts");
      const opts = { name: "ok-plugin", entry, cacheDir: tmp.path("cache") };

      const first = await buildPlugin(opts);

      // 改写真实代码并显式把 mtime 拨到未来。注意：注释与未引用的顶层 const 都会被
      // esbuild 擦除/tree-shake，改 default-export 对象的属性才能保证产物字节变化。
      tmp.writePlugin("ok-plugin", {
        ...OK_PLUGIN_FILES,
        "index.ts": OK_PLUGIN_FILES["index.ts"].replace(
          'name: "ok-plugin",',
          'name: "ok-plugin",\n  rebuildMarker: "v2",',
        ),
      });
      const future = new Date(Date.now() + 5_000);
      utimesSync(entry, future, future);

      const second = await buildPlugin(opts);
      expect(second.outfile).not.toBe(first.outfile);
      expect(second.artifactHash).not.toBe(first.artifactHash);
      // 旧缓存不主动 GC（α2 明文边界），两个文件并存。
      expect(existsSync(first.outfile)).toBe(true);
      expect(existsSync(second.outfile)).toBe(true);
    } finally {
      tmp.cleanup();
    }
  });

  it("语法错误：esbuild 失败以 rejection 透出（错误不吞，交 loader 投影 pluginLoadError）", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("broken-plugin", BROKEN_PLUGIN_FILES);
      await expect(
        buildPlugin({
          name: "broken-plugin",
          entry: join(pluginDir, "index.ts"),
          cacheDir: tmp.path("cache"),
        }),
      ).rejects.toThrow();
    } finally {
      tmp.cleanup();
    }
  });
});

describe("v2 loader β3 client 半构建", () => {
  it("browser 产物：-client- 中缀命名、64 位 hash、本地相对导入被全量打进同一份 bundle", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("ok-client-plugin", OK_CLIENT_PLUGIN_FILES);
      const cacheDir = tmp.path("cache");

      const artifact = await buildClientPlugin({
        name: "ok-client-plugin",
        entry: join(pluginDir, "client", "index.tsx"),
        cacheDir,
      });

      expect(basename(artifact.outfile)).toMatch(/^ok-client-plugin-client-\d+\.mjs$/);
      expect(HASH_64.test(artifact.artifactHash)).toBe(true);
      const code = readFileSync(artifact.outfile, "utf8");
      // greet 是本地相对导入：browser 半不设 external，函数体必须内联进同一份产物。
      expect(code).toContain("hello ");
      // 同 host 半一致的 grep 断言：产物里不得有 warpcode 运行时包说明符。
      expect(code).not.toMatch(/["']warpcode\//);
      expect(code).not.toMatch(/require\(["']warpcode/);
    } finally {
      tmp.cleanup();
    }
  });

  it("client 半语法错误同样以 rejection 透出，可被归一化函数消费", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("broken-client", {
        "plugin.json": JSON.stringify({
          name: "broken-client",
          entry: "index.ts",
          clientEntry: "client/index.tsx",
        }),
        "index.ts": "export {};\n",
        "client/index.tsx": "const broken = (;\n",
      });

      await expect(
        buildClientPlugin({
          name: "broken-client",
          entry: join(pluginDir, "client", "index.tsx"),
          cacheDir: tmp.path("cache"),
        }),
      ).rejects.toThrow();
    } finally {
      tmp.cleanup();
    }
  });

  it("needle-client 模板在无 node_modules 的孤立工作区原样可构建：harness 兜底解析 React，CSS 内联单产物", async () => {
    const tmp = makeTmpWorkspace();
    try {
      // 直接用脚手架模板落盘：这是 dogfood 零终端流程的真实起点，不替换任何文件。
      // tmp 工作区向上没有 node_modules，react/react-dom 只能经 nodePaths 兜底命中。
      const pluginDir = tmp.writePlugin(
        "tpl-needle-client",
        getScaffoldTemplate("tpl-needle-client", "needle-client"),
      );
      const cacheDir = tmp.path("cache");

      const artifact = await buildClientPlugin({
        name: "tpl-needle-client",
        entry: join(pluginDir, "client", "index.tsx"),
        cacheDir,
      });

      const code = readFileSync(artifact.outfile, "utf8");
      // React 运行时确实被整包打进来（Symbol 回退字符串是稳定锚点），
      // 且不存在残留的裸 react 说明符——浏览器里没有 node_modules 可供二次解析。
      expect(code).toContain("react.element");
      expect(code).not.toMatch(/\bfrom\s*["']react(\/[^"']*)?["']/);
      expect(code).not.toMatch(/require\(["']react/);
      // NODE_ENV 替换到位：沙箱里没有 process 对象，残留访问会直接 ReferenceError。
      expect(code).not.toContain("process.env.NODE_ENV");
      // CSS 内联：样式文本与注入代码在同一份 .mjs，缓存目录没有第二个产物文件。
      expect(code).toContain("needle-client-root");
      expect(code).toContain('data-warpcode-plugin-style');
      const outputs = readdirSync(cacheDir);
      expect(outputs).toHaveLength(1);
      expect(outputs[0].endsWith(".mjs")).toBe(true);
      // 模板自带的桥接代码与挂载点都活着。
      expect(code).toContain("warpcode:ready");
      expect(code).toContain("needle-client-mount");
    } finally {
      tmp.cleanup();
    }
  });

  it("CSS 转义保真：样式文本中的引号与反斜杠经字符串字面量安全内联", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("css-inline", {
        "plugin.json": JSON.stringify({
          name: "css-inline",
          entry: "index.ts",
          clientEntry: "client/index.tsx",
        }),
        "index.ts": "export {};\n",
        "client/index.tsx": `import "./styles.css";
export const marker = "css-inline-ok";
`,
        "client/styles.css": `.q { content: "a\\b"; }\n`,
      });

      const artifact = await buildClientPlugin({
        name: "css-inline",
        entry: join(pluginDir, "client", "index.tsx"),
        cacheDir: tmp.path("cache"),
      });
      const code = readFileSync(artifact.outfile, "utf8");
      expect(code).toContain("css-inline-ok");
      // 内联虚拟模块存在，且没有伴随 .css 产物。
      expect(code).toContain('data-warpcode-plugin-style');
      expect(readdirSync(tmp.path("cache")).filter((f) => f.endsWith(".css"))).toHaveLength(0);
    } finally {
      tmp.cleanup();
    }
  });
});

describe("v2 loader β3 诊断归一化", () => {
  it("真实 esbuild BuildFailure：坐标 1-based、file 裁成插件相对路径、target 透传", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("broken-plugin", BROKEN_PLUGIN_FILES);
      let caught: unknown;
      try {
        await buildPlugin({
          name: "broken-plugin",
          entry: join(pluginDir, "index.ts"),
          cacheDir: tmp.path("cache"),
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeDefined();

      const diagnostics = normalizeBuildDiagnostics(caught, pluginDir, "host");
      expect(diagnostics.length).toBeGreaterThan(0);
      const first = diagnostics[0];
      expect(first.target).toBe("host");
      expect(first.file).toBe("index.ts");
      expect(first.line).toBe(1);
      // esbuild column 是 0-based，归一化后必须是严格正的 1-based。
      expect(first.column).toBeGreaterThanOrEqual(1);
      expect(first.text.length).toBeGreaterThan(0);
    } finally {
      tmp.cleanup();
    }
  });

  it("结构断言假故障：node_modules 与插件外路径归空串、列号 +1、可选字段按存在性透出", () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.path("plugins", "demo");
      const fakeFailure = {
        errors: [
          {
            text: "插件内错误",
            location: {
              file: join(pluginDir, "client", "index.tsx"),
              line: 3,
              column: 7,
              length: 5,
              lineText: "const x = 1;",
            },
          },
          {
            text: "依赖包内错误",
            location: { file: join(pluginDir, "node_modules", "dep", "index.js"), line: 1, column: 0 },
          },
          {
            text: "插件目录外错误",
            location: { file: join(tmp.path("other"), "x.ts"), line: 2, column: 1 },
          },
          {
            // esbuild 真实产出就是这种相对 cwd 的路径，显式注入 cwd 验证折算分支。
            text: "相对路径错误",
            location: { file: join(".", "client", "relative.tsx"), line: 9, column: 0 },
          },
          { text: "无定位错误" },
        ],
      };

      const diagnostics = normalizeBuildDiagnostics(fakeFailure, pluginDir, "client", pluginDir);
      expect(diagnostics).toHaveLength(5);
      expect(diagnostics[0]).toMatchObject({
        file: "client/index.tsx",
        line: 3,
        column: 8, // 0-based 7 换算为 1-based 8
        length: 5,
        lineText: "const x = 1;",
        target: "client",
      });
      expect(diagnostics[1].file).toBe("");
      expect(diagnostics[1].column).toBe(1);
      expect(diagnostics[2].file).toBe("");
      // 相对 cwd 的路径经折算后同样得到插件相对路径。
      expect(diagnostics[3]).toMatchObject({
        file: "client/relative.tsx",
        line: 9,
        column: 1,
        target: "client",
      });
      expect(diagnostics[4]).toMatchObject({ file: "", line: 0, column: 0, target: "client" });
      // 无定位的诊断不得凭空带上可选字段。
      expect(diagnostics[4].length).toBeUndefined();
      expect(diagnostics[4].lineText).toBeUndefined();
    } finally {
      tmp.cleanup();
    }
  });

  it("非 BuildFailure 与空 errors 数组回退为单条无定位诊断，非 Error 值不抛", () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.path("plugins", "demo");
      expect(normalizeBuildDiagnostics(new Error("boom"), pluginDir, "client")).toEqual([
        { file: "", line: 0, column: 0, text: "boom", target: "client" },
      ]);
      const fromString = normalizeBuildDiagnostics("字符串异常", pluginDir, "host");
      expect(fromString[0].text).toBe("字符串异常");
      const fromEmpty = normalizeBuildDiagnostics({ errors: [] }, pluginDir, "host");
      expect(fromEmpty[0].file).toBe("");
      expect(fromEmpty[0].target).toBe("host");
    } finally {
      tmp.cleanup();
    }
  });
});

describe("v2 loader β3 联合信任 hash", () => {
  it("host-only 分支与 α2 单产物 hash 字节恒等（trust.json 零迁移锚点）", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("ok-client-plugin", OK_CLIENT_PLUGIN_FILES);
      const cacheDir = tmp.path("cache");
      const host = await buildPlugin({
        name: "ok-client-plugin",
        entry: join(pluginDir, "index.ts"),
        cacheDir,
      });

      // 不是"算法等价"，就是同一个 hashFile 调用——存量信任记录原样有效。
      expect(joinArtifactHash(host.outfile)).toBe(host.artifactHash);
    } finally {
      tmp.cleanup();
    }
  });

  it("双半 hash：异于 host-only、拼接顺序敏感、client 改动漂移而 host 稳定", async () => {
    const tmp = makeTmpWorkspace();
    try {
      const pluginDir = tmp.writePlugin("ok-client-plugin", OK_CLIENT_PLUGIN_FILES);
      const cacheDir = tmp.path("cache");
      const hostOpts = {
        name: "ok-client-plugin",
        entry: join(pluginDir, "index.ts"),
        cacheDir,
      };
      const clientEntry = join(pluginDir, "client", "index.tsx");
      const clientOpts = {
        name: "ok-client-plugin",
        entry: clientEntry,
        cacheDir,
      };

      const host = await buildPlugin(hostOpts);
      const client = await buildClientPlugin(clientOpts);
      const joint = joinArtifactHash(host.outfile, client.outfile);
      expect(HASH_64.test(joint)).toBe(true);
      expect(joint).not.toBe(host.artifactHash);
      // 顺序是信任协议的一部分：反序拼接必须得到不同 hash。
      expect(joinArtifactHash(client.outfile, host.outfile)).not.toBe(joint);

      // client 半改动 + mtime 前进：新产物、联合 hash 漂移。
      writeFileSync(clientEntry, `${readFileSync(clientEntry, "utf8")}\nexport const v2Marker = 1;\n`);
      const future = new Date(Date.now() + 5_000);
      utimesSync(clientEntry, future, future);
      const client2 = await buildClientPlugin(clientOpts);
      expect(client2.outfile).not.toBe(client.outfile);
      expect(joinArtifactHash(host.outfile, client2.outfile)).not.toBe(joint);

      // host 半未动：重建产物与 hash 保持稳定，证明联合 hash 的两半互不污染。
      const host2 = await buildPlugin(hostOpts);
      expect(host2.artifactHash).toBe(host.artifactHash);
    } finally {
      tmp.cleanup();
    }
  });
});

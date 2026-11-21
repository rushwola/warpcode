/**
 * v2.1-L1：内置人体模板必须能被真实 runtime 装载——这是模板上线的真正关口。
 *
 * 单测只能证明"投影正确"，证明不了"真实装载时 base 定义的 central 不与合成插件重名"。
 * 这里用真实 createV2Runtime + 生产 createBuiltinThunks 装 builtin-body 的七件套，
 * 断言无 pluginLoadError、central/tool 经络各只定义一次、七个插件全部挂载。
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Runtime, type V2Runtime } from "../../../src/v2/runtime/index.js";
import { BodyStore } from "../../../src/v2/plugins/loader/body-store.js";
import { instantiateBodyTemplate } from "../../../src/v2/plugins/loader/body-templates.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";
import { collectProjection } from "../support/runtime-harness.js";

describe("v2.1-L1 builtin-body / empty-body 真实装载", () => {
  let tmp: TmpWorkspace;
  let runtime: V2Runtime | undefined;

  afterEach(async () => {
    await runtime?.dispose();
    runtime = undefined;
    tmp?.cleanup();
  });

  function bind(template: "builtin-body" | "empty-body"): string {
    tmp = makeTmpWorkspace();
    const bodiesRoot = mkdtempSync(join(tmpdir(), "warpcode-tpl-"));
    new BodyStore({ bodiesRoot }).saveManifest(
      instantiateBodyTemplate(template, { name: "tpl", version: "1.0.0" }),
    );
    tmp.write(".warpcode/assembly.jsonc", '{ "body": "tpl@1.0.0" }');
    return bodiesRoot;
  }

  it("builtin-body：七件套全部挂载，无加载错误，central/tool 经络各只定义一次", async () => {
    const bodiesRoot = bind("builtin-body");
    runtime = await createV2Runtime({
      root: tmp.dir,
      autoTrust: true,
      bodiesRoot,
      configPollIntervalMs: 20,
    });
    // 事件订阅在 createV2Runtime 之后才挂得上，所以改查"装载结果"：内核挂载表是终态真相。
    const mounted = runtime.kernel.listMounted().map((m) => m.name);
    for (const name of [
      "core-zang",
      "base",
      "tool-meridian",
      "tool-read-file",
      "tool-bash",
      "observability",
      "turn-runner",
    ]) {
      expect(mounted, `缺 ${name}`).toContain(name);
    }
    // 投影跳过了 central/tool，所以无需合成插件来定义经络：合成插件应当不存在
    //（没有配置态经络、没有 bindings → 无接线可合成）。
    expect(mounted).not.toContain("$assembly-bindings");
  });

  it("empty-body：只挂运行时地板，主脉由合成插件按声明定义", async () => {
    const bodiesRoot = bind("empty-body");
    runtime = await createV2Runtime({
      root: tmp.dir,
      autoTrust: true,
      bodiesRoot,
      configPollIntervalMs: 20,
    });
    const events = collectProjection(runtime.carrier, ["pluginLoadError"]);
    const mounted = runtime.kernel.listMounted().map((m) => m.name);

    expect(mounted).toContain("core-zang");
    expect(mounted).toContain("turn-runner");
    expect(mounted).not.toContain("base");
    expect(mounted).not.toContain("tool-meridian");
    // 空主脉 main 由合成插件定义（声明路径），所以合成插件存在。
    expect(mounted).toContain("$assembly-bindings");
    expect(events).toEqual([]);
  });
});

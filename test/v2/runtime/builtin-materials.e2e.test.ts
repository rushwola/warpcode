/**
 * β4 内置部件素材端到端：生产内置 thunk 以富形态 {plugin, module} 返回，
 * tool-meridian 的 safetyNeedlePrimitive 经 materialsQuery 进入素材目录，
 * 证明内置部件与 file 插件在素材机制上同构（规格验收 #2）。
 */
import { describe, expect, it } from "vitest";
import { createV2Runtime } from "../../../src/v2/runtime/index.js";
import { makeTmpWorkspace } from "../support/tmp-workspace.js";
import { waitFor } from "../support/runtime-harness.js";
import type { ProjectionEvents } from "../../../src/v2/contract/events.js";

describe("β4 内置 thunk 富返回与素材目录", () => {
  it("默认人体的 tool-meridian 命名原语出现在 materialsResult", async () => {
    const tmp = makeTmpWorkspace();
    try {
      // 不覆盖 builtins：走生产 createBuiltinThunks（七个富形态 thunk）。
      const runtime = await createV2Runtime({
        root: tmp.dir,
        permissionRequester: { request: async () => "allow-always" },
      });
      await runtime.assembleInitial();

      const results: ProjectionEvents["materialsResult"][] = [];
      runtime.carrier.on("materialsResult", (p) => results.push(p as never));
      await runtime.carrier.send({ kind: "materialsQuery", requestId: "mat-1" });

      await waitFor(() => results.length === 1);
      const items = results[0].items;
      const safety = items.find((item) => item.export === "safetyNeedlePrimitive");
      expect(safety).toMatchObject({
        plugin: "tool-meridian",
        kind: "needle",
        needleKind: "wrap",
      });
      expect(safety?.suggest).toEqual({
        meridian: "tool",
        point: "after:guardedExecute",
      });

      // 合成插件本身不贡献素材（它没有命名空间条目）。
      expect(items.every((item) => item.plugin !== "$assembly-bindings")).toBe(true);
      await runtime.dispose();
    } finally {
      tmp.cleanup();
    }
  });
});

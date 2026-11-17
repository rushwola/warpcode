/**
 * pluginEvent 信封的测试生产者（spec §4.3/§13.8）。
 *
 * β2 没有任何生产插件发 pluginEvent——本文件用一个 on-disk DIY 工具插件充当
 * 唯一真实生产者：execute 内经 execCtx.zang.projection 直接发投影事件，证明
 * 闭合事件表留给插件自定义 UI 的数据缝是通的。客户端路由的另一半在
 * test/entrypoints/web/client/app.smoke.test.tsx 的槽位缝冒烟里断言。
 */
import { describe, expect, it } from "vitest";
import type { LlmToolCallContent } from "../../../../src/llm/provider.js";
import { makeTmpWorkspace } from "../../support/tmp-workspace.js";
import {
  attachEnvironment,
  buildRuntime,
  queueLlmFactory,
  ScriptedPermission,
  textAnswerScript,
  toolCallScript,
  writeAssembly,
} from "./harness.js";

/**
 * DIY 工具插件夹具：ping 工具被调用时向投影总线发一封 pluginEvent。
 * 与 diyEchoFiles 同构（plugin.json + index.ts，经 loader esbuild 装载），
 * 只做类型导入（warpcode/kernel-types），投影总线经 zang 定位器结构收窄获取，
 * 不引入任何运行时依赖。
 */
function pluginEventFiles(): Record<string, string> {
  return {
    "plugin.json": JSON.stringify({ name: "diy-event", version: "0.0.1", entry: "index.ts" }),
    "index.ts": `import type { Plugin } from "warpcode/kernel-types";
const plugin: Plugin = {
  name: "diy-event",
  setup(ctx) {
    ctx.service(
      "tool:ping",
      () => ({
        name: "ping",
        description: "测试生产者：调用即向投影总线发一封 pluginEvent 信封",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
          additionalProperties: false,
        },
        readOnly: true,
        classify: () => "read_only",
        async execute(execCtx, input) {
          // projection 是注册脏腑，turn-runner 每 turn 预热，工具执行时必已构造。
          const projection = execCtx.zang.projection as {
            emit(event: string, payload: unknown): void;
          };
          projection.emit("pluginEvent", {
            plugin: "diy-event",
            kind: "ping",
            payload: { echo: (input as { text: string }).text },
          });
          return { content: "emitted" };
        },
      }),
      { inject: ["projection"] },
    );
  },
};
export default plugin;
`,
  };
}

describe("v2 pluginEvent 测试生产者：DIY 工具 → 投影总线 → 载体", () => {
  it("工具 execute 发出的信封经 in-process 载体原样到达，形状与契约逐字一致", async () => {
    const tmp = makeTmpWorkspace("warpcode-plugin-event-");
    // 不挂内置工具，工具注册表应只枚举到 DIY 的 ping（与场景 6 同纪律）。
    const assemblyPath = writeAssembly(tmp, [
      "builtin:core-zang",
      "builtin:base",
      "builtin:tool-meridian",
      "builtin:observability",
      "builtin:turn-runner",
      "file:diy-event",
    ]);
    tmp.writePlugin("diy-event", pluginEventFiles());
    // 只有装配期一次插件信任询问；read_only 工具默认放行，不产生 tool_confirm。
    const permission = new ScriptedPermission(["allow-always"]);

    const pingCall: LlmToolCallContent = {
      type: "tool_call",
      id: "tc-ping-1",
      name: "ping",
      input: { text: "hi" },
    };
    const { factory } = queueLlmFactory([
      toolCallScript(pingCall),
      textAnswerScript("msg-ping-1", "信封已发。"),
    ]);

    const built = await buildRuntime(tmp, { llmFactory: factory, permission, assemblyPath });
    try {
      const env = await attachEnvironment("inprocess", built);
      try {
        const { carrier, trace } = env;
        await carrier.send({ kind: "sendUserMessage", text: "发一封插件事件" });
        await trace.waitFor(
          (events) => events.some((e) => e.event === "turnComplete"),
          "turnComplete 到达",
        );

        const hits = trace.events.filter((e) => e.event === "pluginEvent");
        expect(hits).toHaveLength(1);
        // 契约逐字形状：{plugin, kind, payload} 三字段，不许插件私开事件名。
        expect(hits[0].payload).toEqual({
          plugin: "diy-event",
          kind: "ping",
          payload: { echo: "hi" },
        });
        expect(permission.calls).toHaveLength(1);
        expect(permission.calls[0].kind).toBe("plugin_trust");
      } finally {
        await env.disposeTransport();
      }
    } finally {
      await built.dispose();
    }
  });
});

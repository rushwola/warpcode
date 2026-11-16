/**
 * ToolRegistryZang 单测：前缀过滤、协议轨投影、形状校验 loud fail、
 * 热替换后枚举见新版本、空表降级。
 *
 * 注册表自己不持实例：每次调用经 kernel.serviceKeys() + snapshot 现取，
 * 所以这里的 reload 用例同时验证了"不缓存"这条句柄纪律。
 */
import { describe, expect, it } from "vitest";
import type { Plugin } from "../../../src/v2/kernel/index.js";
import { makeKernelHarness } from "../support/kernel-harness.js";
import { construct } from "../support/kernel-harness.js";
import { createToolRegistryZang } from "../../../src/v2/plugins/tool-meridian/registry.js";
import type {
  ToolDefinition,
  ToolRegistryZang,
} from "../../../src/v2/plugins/tool-meridian/types.js";

/** 造一个最小合法工具定义。 */
function fakeTool(name: string, extra: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name,
    description: `fake ${name}`,
    inputSchema: { type: "object", properties: {} },
    readOnly: true,
    execute: async () => ({ content: `ok:${name}` }),
    ...extra,
  };
}

/** 把一批工具（或畸形实例）挂成 tool: 前缀服务的测试插件。 */
function toolPlugin(
  entries: Array<{ key: string; instance: unknown }>,
  pluginName = "test-tools",
): Plugin {
  // Kernel 在 createPlugin 闭包外不可见，由调用方拿到 kernel 后 mount；
  // 这里只返回插件描述，实际 mount 在各用例里完成（需要 kernel 引用）。
  return {
    name: pluginName,
    setup(ctx) {
      for (const entry of entries) {
        ctx.service(entry.key, () => entry.instance);
      }
    },
  };
}

describe("v2 ToolRegistryZang 工具注册表脏腑", () => {
  it("只枚举 tool: 前缀服务，非工具脏腑被过滤", async () => {
    const { kernel, host } = await makeKernelHarness();
    try {
      await kernel.mount(
        toolPlugin([
          { key: "tool:echo", instance: fakeTool("echo") },
          { key: "projection-helper", instance: { nope: true } },
          { key: "tool:read_file", instance: fakeTool("read_file") },
        ]),
      );

      const registry = construct(createToolRegistryZang(kernel));
      const tools = await registry.list();
      expect(tools.map((t) => t.name)).toEqual(["echo", "read_file"]);
    } finally {
      await kernel.unmount(host).catch(() => {});
    }
  });

  it("schemas() 只投影 name/description/inputSchema 三个协议字段", async () => {
    const { kernel, host } = await makeKernelHarness();
    try {
      const echo = fakeTool("echo", { readOnly: false });
      await kernel.mount(toolPlugin([{ key: "tool:echo", instance: echo }]));

      const registry = construct(createToolRegistryZang(kernel));
      expect(await registry.schemas()).toEqual([
        {
          name: "echo",
          description: "fake echo",
          inputSchema: { type: "object", properties: {} },
        },
      ]);
      // execute/readOnly/classify 等 harness 内部字段绝不能进协议轨。
      const projected = (await registry.schemas())[0] as Record<string, unknown>;
      expect(projected).not.toHaveProperty("execute");
      expect(projected).not.toHaveProperty("readOnly");
    } finally {
      await kernel.unmount(host).catch(() => {});
    }
  });

  it("形状非法（含名字与服务键后缀不一致）时枚举 loud fail", async () => {
    const { kernel, host } = await makeKernelHarness();
    try {
      await kernel.mount(
        toolPlugin([
          { key: "tool:not-an-object", instance: "i am a string" },
          { key: "tool:echo", instance: fakeTool("echo") },
        ]),
      );

      const registry = construct(createToolRegistryZang(kernel));
      await expect(registry.list()).rejects.toThrow(/工具服务 "tool:not-an-object"/);
    } finally {
      await kernel.unmount(host).catch(() => {});
    }
  });

  it("定义名与 tool: 后缀不一致时 loud fail", async () => {
    const { kernel, host } = await makeKernelHarness();
    try {
      const wrongName = fakeTool("actual-name");
      await kernel.mount(toolPlugin([{ key: "tool:service-name", instance: wrongName }]));

      const registry = construct(createToolRegistryZang(kernel));
      await expect(registry.list()).rejects.toThrow(/服务键后缀 "service-name" 不一致/);
    } finally {
      await kernel.unmount(host).catch(() => {});
    }
  });

  it("热替换：卸载旧工具插件、挂载新版本后，下一次枚举立即看到新实例（不缓存）", async () => {
    const { kernel, host } = await makeKernelHarness();
    try {
      const registry = construct(createToolRegistryZang(kernel));

      const v1 = kernel.createPlugin("tool-echo", (ctx) => {
        ctx.service("tool:echo", () => fakeTool("echo", { description: "version 1" }));
      });
      await kernel.mount(v1);
      expect((await registry.get("echo"))?.description).toBe("version 1");

      // 模拟 loader reload：先卸后装（同名插件对象身份不同）。
      await kernel.unmount(v1);
      const v2 = kernel.createPlugin("tool-echo", (ctx) => {
        ctx.service("tool:echo", () => fakeTool("echo", { description: "version 2" }));
      });
      await kernel.mount(v2);
      expect((await registry.get("echo"))?.description).toBe("version 2");
    } finally {
      await kernel.unmount(host).catch(() => {});
    }
  });

  it("空表降级：没有任何 tool: 服务时 list/schemas 为空数组、get 返回 undefined", async () => {
    const { kernel, host } = await makeKernelHarness();
    try {
      // 只挂了 host 的 projection 脏腑，没有工具。
      const registry: ToolRegistryZang = construct(createToolRegistryZang(kernel));
      expect(await registry.list()).toEqual([]);
      expect(await registry.schemas()).toEqual([]);
      expect(await registry.get("anything")).toBeUndefined();
    } finally {
      await kernel.unmount(host).catch(() => {});
    }
  });
});

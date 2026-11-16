/**
 * 工具目录针单测：central 脉 before:cai 穴道上的 insert 针（spec §6）。
 *
 * 经真实内核装配（projection 宿主 + sessions + base + tool-meridian + 假工具服务），
 * 但直接驱动针处理器而非跑整条中脉——针的全部输入就是 qi，前置消息/续跑 step 都可
 * 精确构造。双轨一致性在本文件内闭环：消息轨 JSON 与注册表 schemas() 逐字段比对。
 */
import { describe, expect, it, vi } from "vitest";
import type { LlmToolDefinition } from "../../../src/llm/provider.js";
import {
  CATALOG_MARKER_PREFIX,
  createCatalogNeedle,
  renderCatalog,
} from "../../../src/v2/plugins/tool-meridian/needles/catalog.js";
import { createBasePlugin } from "../../../src/v2/plugins/base/index.js";
import { createToolMeridianPlugin } from "../../../src/v2/plugins/tool-meridian/index.js";
import type {
  ToolDefinition,
  ToolRegistryZang,
} from "../../../src/v2/plugins/tool-meridian/types.js";
import { createSessionsZang } from "../../../src/v2/plugins/core-zang/sessions.js";
import type { SessionsZang } from "../../../src/v2/plugins/core-zang/sessions.js";
import type { TurnQi } from "../../../src/v2/contract/qi.js";
import { ScriptedPermission } from "../support/loader-harness.js";
import {
  construct,
  factoryC,
  makeKernelHarness,
} from "../support/kernel-harness.js";
import type { KernelHarness } from "../support/kernel-harness.js";

function echoTool(): ToolDefinition {
  return {
    name: "echo",
    description: "回显输入的测试工具",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
    readOnly: true,
    execute: async () => ({ content: "ok" }),
  };
}

interface CatalogHarness {
  kernel: KernelHarness["kernel"];
  host: KernelHarness["host"];
  sessions: SessionsZang;
  /** 取绑定当前装配快照的 qi；每个用例独立 turnId 以免桶间串号。 */
  makeQi(turnId?: string): TurnQi;
  cleanup(): Promise<void>;
}

/** 装配工具目录针所需的最小人体；tools 为空数组时模拟"有机制、无工具"的装配。 */
async function mountCatalogHarness(tools: ToolDefinition[]): Promise<CatalogHarness> {
  const { kernel, host } = await makeKernelHarness();
  const sessions = construct(createSessionsZang());

  await kernel.mount(
    kernel.createPlugin("test-sessions", (ctx) => {
      ctx.service("sessions", () => sessions);
    }),
  );
  await kernel.mount(createBasePlugin());
  await kernel.mount(
    createToolMeridianPlugin({ kernel, permission: new ScriptedPermission() }),
  );
  for (const tool of tools) {
    await kernel.mount(
      kernel.createPlugin(`test-tool-${tool.name}`, (ctx) => {
        ctx.service(`tool:${tool.name}`, () => tool);
      }),
    );
  }

  // tools 脏腑在空注册表场景同样存在（registry 枚举返回空数组），预热不会失败。
  await kernel.preheat("projection", "sessions", "tools");
  const handle = kernel.snapshot();

  return {
    kernel,
    host,
    sessions,
    makeQi(turnId = "turn-cat") {
      return {
        messages: [],
        turn: { id: turnId, state: "running", abort: new AbortController().signal },
        step: { index: 1 },
        zang: handle.zang,
        results: [],
      };
    },
    async cleanup() {
      handle.release();
      await kernel.unmount(host).catch(() => {});
    },
  };
}

/** 从目录消息正文里抠出 <available_tools> 包裹的 JSON 并解析。 */
function parseCatalog(text: string): LlmToolDefinition[] {
  const match = text.match(/<available_tools>\n([\s\S]*?)\n<\/available_tools>/);
  if (!match) throw new Error("目录消息缺少 <available_tools> 包裹");
  return JSON.parse(match[1]) as LlmToolDefinition[];
}

describe("v2 工具脉 目录 insert 针", () => {
  it("首 step：注入 system 目录消息，气上与 sessions 桶双写（红线 6）", async () => {
    const harness = await mountCatalogHarness([echoTool()]);
    try {
      const qi = harness.makeQi();
      const next = vi.fn(async () => {});

      await createCatalogNeedle()(qi, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(qi.messages).toHaveLength(1);
      const message = qi.messages[0];
      expect(message.id).toBe(`${CATALOG_MARKER_PREFIX}:turn-cat`);
      expect(message.role).toBe("system");
      const text = (message.content[0] as { text: string }).text;
      expect(text).toContain("<available_tools>");
      expect(text).toContain("echo");
      // 三行简短教育：tool_calls 表达 / schema 入参 / 错误反馈勿重试危险命令。
      expect(text).toContain("tool_calls");
      expect(text).toContain("inputSchema");
      expect(text).toContain("不要原样重试");

      // 双写：sessions 桶里同一引用、同一 turnId，replay 不依赖当前装配。
      expect(harness.sessions.getMessages("turn-cat")).toEqual([message]);
    } finally {
      await harness.cleanup();
    }
  });

  it("续跑 step 幂等：同一 turn 跑多遍只注入一条目录，判据完全落在消息通道", async () => {
    const harness = await mountCatalogHarness([echoTool()]);
    try {
      const qi = harness.makeQi("turn-multi");
      const handler = createCatalogNeedle();
      const next = vi.fn(async () => {});

      await handler(qi, next);
      qi.step.index = 2; // 模拟工具结果回灌后的第二遍中脉。
      await handler(qi, next);
      qi.step.index = 3;
      await handler(qi, next);

      expect(qi.messages).toHaveLength(1);
      expect(qi.messages[0].id).toBe("tool-catalog:turn-multi");
      expect(next).toHaveBeenCalledTimes(3); // 每个 step 都正常放行，不短路。
    } finally {
      await harness.cleanup();
    }
  });

  it("消息里已存在同 marker id（replay 场景）：不再重复注入", async () => {
    const harness = await mountCatalogHarness([echoTool()]);
    try {
      const qi = harness.makeQi("turn-replay");
      qi.messages.push({
        id: "tool-catalog:turn-replay",
        role: "system",
        content: [{ type: "text", text: "历史目录" }],
      });
      const next = vi.fn(async () => {});

      await createCatalogNeedle()(qi, next);

      expect(qi.messages).toHaveLength(1);
      expect((qi.messages[0].content[0] as { text: string }).text).toBe("历史目录");
    } finally {
      await harness.cleanup();
    }
  });

  it("空注册表：schemas 为空时不发空目录，静默放行", async () => {
    const harness = await mountCatalogHarness([]);
    try {
      const qi = harness.makeQi("turn-empty");
      const next = vi.fn(async () => {});

      await createCatalogNeedle()(qi, next);

      expect(qi.messages).toEqual([]);
      expect(harness.sessions.getMessages("turn-empty")).toEqual([]);
      expect(next).toHaveBeenCalledTimes(1);
    } finally {
      await harness.cleanup();
    }
  });

  it("工具脉未装载（无 tools 脏腑）：降级为 α2 纯对话，不读 sessions、不报错", async () => {
    // 最小 locator：没有 tools 也没有 sessions，针必须在触碰 sessions 之前放行。
    const zang = factoryC({}).zang;
    const qi = {
      messages: [],
      turn: { id: "turn-a2", state: "running", abort: new AbortController().signal },
      step: { index: 1 },
      zang,
      results: [],
    } as unknown as TurnQi;
    const next = vi.fn(async () => {});

    await createCatalogNeedle()(qi, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(qi.messages).toEqual([]);
  });

  it("双轨一致性：消息轨目录 JSON 与协议轨 schemas() 逐字段相等", async () => {
    const tool = echoTool();
    const harness = await mountCatalogHarness([tool]);
    try {
      const qi = harness.makeQi("turn-dual");
      await createCatalogNeedle()(qi, vi.fn(async () => {}));

      const text = (qi.messages[0].content[0] as { text: string }).text;
      const messageTrack = parseCatalog(text);

      // 协议轨：mou 段将读取的同一注册表视图。
      const registry = qi.zang.tools as ToolRegistryZang;
      const protocolTrack = await registry.schemas();

      expect(messageTrack).toEqual(protocolTrack);
      expect(messageTrack).toEqual([
        {
          name: "echo",
          description: "回显输入的测试工具",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
        },
      ]);
    } finally {
      await harness.cleanup();
    }
  });

  it("renderCatalog：标签包裹 + 三行教育文案，JSON 可被直接解析", () => {
    const schemas: LlmToolDefinition[] = [
      { name: "t1", description: "d1", inputSchema: { type: "object" } },
    ];
    const text = renderCatalog(schemas);
    expect(text.startsWith("<available_tools>\n")).toBe(true);
    expect(text).toContain("\n</available_tools>\n");
    expect(parseCatalog(text)).toEqual(schemas);
    // 教育文案固定三行，防止说明书膨胀回 v1 bash-prompt 的长文模式。
    const educationLines = text.split("\n").filter((line) => /^[123]\./.test(line));
    expect(educationLines).toHaveLength(3);
  });

  it("装配：针挂在 central 脉 before:cai 穴道，kind=insert，属主 tool-meridian", async () => {
    const { kernel, host } = await makeKernelHarness();
    try {
      const added: unknown[] = [];
      kernel.events.subscribe("meridian:needle:added", (p) => added.push(p));
      await kernel.mount(createBasePlugin());
      await kernel.mount(
        createToolMeridianPlugin({ kernel, permission: new ScriptedPermission() }),
      );

      expect(added).toContainEqual({
        meridian: "central",
        point: "before:cai",
        kind: "insert",
        plugin: "tool-meridian",
      });
    } finally {
      await kernel.unmount(host).catch(() => {});
    }
  });
});

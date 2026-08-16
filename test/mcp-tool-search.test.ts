import { describe, expect, it } from "vitest";

import {
  scoreTool,
  searchTools,
  selectExact,
  tokenizeName,
  tokenizeQuery,
  type ToolSearchEntry,
  type ToolSearchIndex,
} from "../src/mcp/search.js";
import { decideDeferral, estimateToolSchemaTokens } from "../src/mcp/adaptive.js";
import { createToolSearchTool } from "../src/tools/tool-search-tool.js";
import { injectMcpState } from "../src/prompt/mcp-section.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { assembleModelInput } from "../src/prompt/assembler.js";
import type { LlmMessage } from "../src/llm/provider.js";
import { DEFAULT_MCP_RUNTIME } from "../src/config/types.js";
import type { McpSessionState } from "../src/session/state-types.js";

// ─── helpers ──────────────────────────────────────────────────────────────

function entry(over: Partial<ToolSearchEntry> & { fullName: string }): ToolSearchEntry {
  return {
    inputSchema: { type: "object", properties: {} },
    ...over,
  };
}

function staticSys(): LlmMessage {
  return { role: "system", content: [{ type: "text", text: "sys" }] };
}

function systemMsg(text: string): LlmMessage {
  return { role: "system", content: [{ type: "text", text }] };
}

function userMsg(text: string): LlmMessage {
  return { role: "user", content: [{ type: "text", text }] };
}

function makeIndex(entries: ToolSearchEntry[]): ToolSearchIndex {
  return { searchEntries: () => entries };
}

/** 内存版 McpSessionState，用于 tool_search 单测。 */
function makeMcpState(initial: string[] = []): McpSessionState {
  const loaded = new Set<string>(initial);
  return {
    markLoaded: (names) => names.forEach((n) => loaded.add(n)),
    getLoaded: () => [...loaded],
  };
}

// ─── tokenize ─────────────────────────────────────────────────────────────

describe("tokenize", () => {
  it("按 _ 和空白拆工具名并小写（连续下划线不产生空 token）", () => {
    expect(tokenizeName("mcp__GitHub__Create_Issue")).toEqual([
      "mcp", "github", "create", "issue",
    ]);
  });

  it("query 按标点/空白拆", () => {
    expect(tokenizeQuery("create, issue; now!")).toEqual(["create", "issue", "now"]);
  });
});

// ─── scoreTool 偏序 ───────────────────────────────────────────────────────

describe("scoreTool 加权偏序", () => {
  it("整串名字子串命中有额外 +10，高于仅部分 token 命中", () => {
    // "createissue" 作为整串是前者名字子串（+10）；后者名字里没有这个子串。
    const substring = entry({ fullName: "mcp__s__createissue" });
    const noSubstring = entry({ fullName: "mcp__s__something_else" });
    expect(scoreTool(substring, "createissue")).toBeGreaterThan(
      scoreTool(noSubstring, "createissue"),
    );
  });

  it("名称命中得分高于仅 description 命中", () => {
    const nameHit = entry({ fullName: "mcp__s__deploy", description: "do things" });
    const descHit = entry({ fullName: "mcp__s__zzz", description: "deploy the app" });
    expect(scoreTool(nameHit, "deploy")).toBeGreaterThan(scoreTool(descHit, "deploy"));
  });

  it("searchHint 命中权重高于 description 命中", () => {
    const hint = entry({ fullName: "mcp__s__a1", description: "x", searchHint: "deploy" });
    const desc = entry({ fullName: "mcp__s__a2", description: "deploy", searchHint: undefined });
    expect(scoreTool(hint, "deploy")).toBeGreaterThan(scoreTool(desc, "deploy"));
  });

  it("所有 query token 都命中名字 token 集合有额外加分", () => {
    const all = entry({ fullName: "mcp__s__create_issue" });
    const one = entry({ fullName: "mcp__s__create_repo" });
    expect(scoreTool(all, "create issue")).toBeGreaterThan(scoreTool(one, "create issue"));
  });

  it("零命中返回 0", () => {
    expect(scoreTool(entry({ fullName: "mcp__s__foo" }), "zzzzz")).toBe(0);
  });
});

// ─── searchTools ──────────────────────────────────────────────────────────

describe("searchTools", () => {
  const entries = [
    entry({ fullName: "mcp__gh__create_issue", description: "create an issue" }),
    entry({ fullName: "mcp__gh__create_repo", description: "create a repo" }),
    entry({ fullName: "mcp__linear__issue_search", description: "search issues" }),
    entry({ fullName: "mcp__gh__delete_repo", description: "permanently delete" }),
  ];

  it("按分数降序，同分按名字字母序", () => {
    const results = searchTools(entries, "create", 10);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].entry.fullName).toBe("mcp__gh__create_issue");
    // 分数非递增
    for (let i = 1; i < results.length; i++) {
      expect(results[i - 1].score).toBeGreaterThanOrEqual(results[i].score);
    }
  });

  it("max_results 截断", () => {
    expect(searchTools(entries, "create", 1)).toHaveLength(1);
  });

  it("零命中返回空数组", () => {
    expect(searchTools(entries, "zzzzzz")).toEqual([]);
  });
});

// ─── selectExact ──────────────────────────────────────────────────────────

describe("selectExact", () => {
  const entries = [entry({ fullName: "mcp__gh__create_issue" })];

  it("精确命中", () => {
    expect(selectExact(entries, "mcp__gh__create_issue")?.fullName).toBe(
      "mcp__gh__create_issue",
    );
  });

  it("trim 后命中", () => {
    expect(selectExact(entries, "  mcp__gh__create_issue  ")?.fullName).toBe(
      "mcp__gh__create_issue",
    );
  });

  it("未命中返回 undefined", () => {
    expect(selectExact(entries, "mcp__gh__nope")).toBeUndefined();
  });
});

// ─── 自适应阈值 ───────────────────────────────────────────────────────────

describe("decideDeferral", () => {
  // 每个可延迟工具 schema 约几十个 token；构造两个确定大小的条目。
  const small = entry({ fullName: "mcp__s__a", description: "tiny" });
  const big = entry({
    fullName: "mcp__s__big",
    description: "x".repeat(2000),
    inputSchema: { type: "object", properties: { huge: { type: "string", description: "y".repeat(2000) } } },
  });

  it("token 小且工具总数在上限内 → 不延迟（全量实体化）", () => {
    const d = decideDeferral([small], 20, DEFAULT_MCP_RUNTIME);
    expect(d.defer).toBe(false);
  });

  it("工具总数超过 deferToolCountCap → 即使 token 小也延迟", () => {
    const runtime = { ...DEFAULT_MCP_RUNTIME, deferToolCountCap: 5 };
    // total = builtin(10) + mcp(1) = 11 > 5
    const d = decideDeferral([small], 11, runtime);
    expect(d.defer).toBe(true);
  });

  it("schema token 超过 deferThreshold → 延迟", () => {
    const runtime = { ...DEFAULT_MCP_RUNTIME, deferThreshold: 100, deferToolCountCap: -1 };
    const d = decideDeferral([big], 1, runtime);
    expect(d.defer).toBe(true);
  });

  it("deferThreshold=-1 关闭 token 维度", () => {
    const runtime = { ...DEFAULT_MCP_RUNTIME, deferThreshold: -1, deferToolCountCap: -1 };
    const d = decideDeferral([big], 1, runtime);
    expect(d.defer).toBe(false);
  });

  it("deferToolCountCap=-1 关闭数量维度", () => {
    const runtime = { ...DEFAULT_MCP_RUNTIME, deferThreshold: -1, deferToolCountCap: -1 };
    const d = decideDeferral([small], 9999, runtime);
    expect(d.defer).toBe(false);
  });

  it("deferThreshold=0 强制延迟（任何非负 token 都不满足 <0）", () => {
    const runtime = { ...DEFAULT_MCP_RUNTIME, deferThreshold: 0, deferToolCountCap: -1 };
    const d = decideDeferral([small], 1, runtime);
    expect(d.defer).toBe(true);
  });

  it("estimateToolSchemaTokens 随 schema 增大而增大", () => {
    expect(estimateToolSchemaTokens(big)).toBeGreaterThan(estimateToolSchemaTokens(small));
  });
});

// ─── tool_search 工具 ─────────────────────────────────────────────────────

describe("createToolSearchTool", () => {
  const entries = [
    entry({ fullName: "mcp__gh__create_issue", description: "create issue" }),
    entry({ fullName: "mcp__gh__delete_repo", description: "delete repo" }),
  ];

  function runTool(
    input: unknown,
    state: McpSessionState,
    idx: ToolSearchIndex = makeIndex(entries),
  ) {
    const tool = createToolSearchTool(idx);
    return tool.run!(input, {
      workspace: {} as never,
      readTracker: {} as never,
      sessionState: { mcp: state },
    });
  }

  it("关键词命中后 markLoaded，并返回 <function> 块", async () => {
    const state = makeMcpState();
    const result = await runTool({ query: "create issue" }, state);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("<function");
    expect(result.content).toContain("mcp__gh__create_issue");
    expect(state.getLoaded()).toContain("mcp__gh__create_issue");
    // delete_repo 不应被加载
    expect(state.getLoaded()).not.toContain("mcp__gh__delete_repo");
  });

  it("select: 前缀走精确加载", async () => {
    const state = makeMcpState();
    const result = await runTool({ query: "select:mcp__gh__delete_repo" }, state);
    expect(result.content).toContain("mcp__gh__delete_repo");
    expect(state.getLoaded()).toEqual(["mcp__gh__delete_repo"]);
  });

  it("零命中返回明确提示且不 markLoaded", async () => {
    const state = makeMcpState();
    const result = await runTool({ query: "zzzzz" }, state);
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("No MCP tools matched");
    expect(state.getLoaded()).toEqual([]);
  });

  it("select 未知名返回零命中提示", async () => {
    const state = makeMcpState();
    const result = await runTool({ query: "select:mcp__gh__nope" }, state);
    expect(result.content).toContain("No MCP tools matched");
    expect(state.getLoaded()).toEqual([]);
  });

  it("max_results 被钳制到 [1,20]", async () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      entry({ fullName: `mcp__s__tool_${i}`, description: "create something" }),
    );
    const state = makeMcpState();
    const result = await runTool({ query: "create", max_results: 1000 }, state, makeIndex(many));
    const matches = result.content.match(/<function /g) ?? [];
    expect(matches.length).toBeLessThanOrEqual(20);
  });

  it("缺少 mcp sessionState 返回错误", async () => {
    const tool = createToolSearchTool(makeIndex(entries));
    const result = await tool.run!({ query: "x" }, {
      workspace: {} as never,
      readTracker: {} as never,
    });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("disabled");
  });

  it("空 query 返回错误", async () => {
    const state = makeMcpState();
    const result = await runTool({ query: "   " }, state);
    expect(result.isError).toBe(true);
  });
});

// ─── injectMcpState ───────────────────────────────────────────────────────

describe("injectMcpState", () => {
  it("有未加载条目时追加一条 system 消息，不修改原数组", () => {
    const messages = [systemMsg("base"), userMsg("hi")];
    const before = messages.length;
    const out = injectMcpState(messages, {
      deferredEntries: [entry({ fullName: "mcp__s__tool_a", description: "does a" })],
      instructions: "",
    });
    expect(out).toHaveLength(before + 1);
    expect(messages).toHaveLength(before); // 原数组未变
    expect(out[out.length - 1].role).toBe("system");
    expect(out[out.length - 1].content[0]).toMatchObject({ type: "text" });
    const text = (out[out.length - 1].content[0] as { text: string }).text;
    expect(text).toContain("mcp__s__tool_a");
    expect(text).toContain("tool_search");
  });

  it("无条目且无 instructions 时返回原数组引用", () => {
    const messages = [systemMsg("base")];
    const out = injectMcpState(messages, { deferredEntries: [], instructions: "" });
    expect(out).toBe(messages);
  });

  it("有 instructions 但无未加载条目时也注入", () => {
    const messages = [systemMsg("base")];
    const out = injectMcpState(messages, {
      deferredEntries: [],
      instructions: "Be careful with this server.",
    });
    expect(out).toHaveLength(2);
    const text = (out[1].content[0] as { text: string }).text;
    expect(text).toContain("Be careful with this server.");
  });

  it("过长描述被截断为单行", () => {
    const messages = [systemMsg("base")];
    const out = injectMcpState(messages, {
      deferredEntries: [
        entry({ fullName: "mcp__s__a", description: "x".repeat(500) }),
      ],
      instructions: "",
    });
    const text = (out[1].content[0] as { text: string }).text;
    // 截断到约 100 字符 + 省略号
    expect(text).toContain("…");
  });
});

// ─── assembler 集成：deferred 导出 + MCP 尾消息 ──────────────────────────

describe("assembleModelInput MCP 集成", () => {
  function registryWithTools(): ToolRegistry {
    const r = new ToolRegistry();
    r.register({
      name: "read_file",
      description: "read",
      inputSchema: { type: "object", properties: {} },
      isReadOnly: true,
      isConcurrencySafe: true,
    });
    r.register({
      name: "mcp__s__loaded",
      description: "[MCP: s] loaded",
      inputSchema: { type: "object", properties: { a: { type: "string" } } },
      isReadOnly: false,
      isConcurrencySafe: false,
      deferred: true,
    });
    r.register({
      name: "mcp__s__hidden",
      description: "[MCP: s] hidden",
      inputSchema: { type: "object", properties: {} },
      isReadOnly: false,
      isConcurrencySafe: false,
      deferred: true,
    });
    r.register({
      name: "mcp__s__always",
      description: "[MCP: s] always",
      inputSchema: { type: "object", properties: {} },
      isReadOnly: true,
      isConcurrencySafe: false,
      deferred: false,
    });
    return r;
  }

  it("未配置 mcpSource 时所有 deferred 工具都不导出", () => {
    const tools = registryWithTools();
    const input = assembleModelInput({
      staticSystemPrompt: staticSys(),
      history: [userMsg("hi")],
      contextWindowSize: 1_000_000,
      tools,
      todos: [],
      mode: "default",
    });
    const names = input.tools.map((t) => t.name).sort();
    expect(names).toEqual(["mcp__s__always", "read_file"]);
    expect(input.meta.injectedDynamicSections).not.toContain("mcp");
  });

  it("mcpSource 生效：延迟模式只导出已加载的 deferred 工具，并追加尾消息", () => {
    const tools = registryWithTools();
    const hiddenEntry = entry({
      fullName: "mcp__s__hidden",
      description: "hidden tool",
    });
    const input = assembleModelInput({
      staticSystemPrompt: staticSys(),
      history: [userMsg("hi")],
      contextWindowSize: 1_000_000,
      tools,
      todos: [],
      mode: "default",
      mcpSource: {
        buildInjection: (sessionLoaded) => ({
          // 延迟模式：effectiveLoaded 就是会话已加载集合
          effectiveLoaded: new Set(sessionLoaded),
          injection: { deferredEntries: [hiddenEntry], instructions: "" },
        }),
      },
      loadedMcpTools: new Set(["mcp__s__loaded"]),
    });
    const names = input.tools.map((t) => t.name).sort();
    // loaded + always + 内置导出；hidden 不导出
    expect(names).toEqual(["mcp__s__always", "mcp__s__loaded", "read_file"]);
    expect(input.meta.injectedDynamicSections).toContain("mcp");
    // 尾消息里列出 hidden
    const last = input.messages[input.messages.length - 1];
    const text = last.content[0];
    expect(text).toMatchObject({ type: "text" });
    expect((text as { text: string }).text).toContain("mcp__s__hidden");
  });

  it("全量实体化：mcpSource 把所有 MCP 工具名加入 effectiveLoaded，无尾消息", () => {
    const tools = registryWithTools();
    const input = assembleModelInput({
      staticSystemPrompt: staticSys(),
      history: [userMsg("hi")],
      contextWindowSize: 1_000_000,
      tools,
      todos: [],
      mode: "default",
      mcpSource: {
        buildInjection: () => ({
          effectiveLoaded: new Set(["mcp__s__loaded", "mcp__s__hidden", "mcp__s__always"]),
          injection: { deferredEntries: [], instructions: "" },
        }),
      },
      loadedMcpTools: new Set(),
    });
    const names = input.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "mcp__s__always",
      "mcp__s__hidden",
      "mcp__s__loaded",
      "read_file",
    ]);
    expect(input.meta.injectedDynamicSections).not.toContain("mcp");
  });
});

// ─── Step 19：上下文裁剪穿越 ──────────────────────────────────────────────
//
// loadedMcpTools 挂在会话级（RunningSession），与 messages 历史解耦。assembler 每轮
// 在 prepareForInference 裁剪之后才用它决定导出哪些 MCP schema、追加哪些延迟清单行。
// 因此长会话触发裁剪时：已加载工具必须仍在下一轮 tools 数组里，尾消息清单不得再列它。
// 这组测试用一个小 context window 强制裁剪，断言"MCP 状态穿越裁剪存活"。

describe("Step 19 — MCP 穿越上下文裁剪", () => {
  function registryWithTools(): ToolRegistry {
    const r = new ToolRegistry();
    r.register({
      name: "read_file",
      description: "read",
      inputSchema: { type: "object", properties: {} },
      isReadOnly: true,
      isConcurrencySafe: true,
    });
    r.register({
      name: "mcp__s__loaded",
      description: "[MCP: s] already loaded this session",
      inputSchema: { type: "object", properties: { a: { type: "string" } } },
      isReadOnly: false,
      isConcurrencySafe: false,
      deferred: true,
    });
    r.register({
      name: "mcp__s__unloaded",
      description: "[MCP: s] not loaded yet",
      inputSchema: { type: "object", properties: {} },
      isReadOnly: false,
      isConcurrencySafe: false,
      deferred: true,
    });
    return r;
  }

  /** 构造足够长、必然触发裁剪的历史（多轮 user/assistant 长文本）。 */
  function longHistory(): LlmMessage[] {
    // 默认 keepRecentRounds=10；分组后每组约 2 条消息，需要 >11 组才会真正裁掉。
    const chunk = "y".repeat(10_000);
    const history: LlmMessage[] = [];
    for (let i = 0; i < 14; i++) {
      history.push({ role: "user", content: [{ type: "text", text: chunk + i }] });
      history.push({
        id: `msg-${i}`,
        role: "assistant",
        content: [{ type: "text", text: chunk + i }],
      });
    }
    return history;
  }

  /** 尾消息（最后一条 system）文本便捷读取。 */
  function tailText(messages: LlmMessage[]): string {
    const last = messages[messages.length - 1];
    const block = last.content[0];
    return block && "text" in block ? block.text : "";
  }

  it("裁剪发生后，已加载 MCP 工具仍在 tools 数组，未加载工具仍不导出", () => {
    const tools = registryWithTools();
    const input = assembleModelInput({
      staticSystemPrompt: staticSys(),
      history: longHistory(),
      // 小窗口强制裁剪（阈值 ≈ 窗口 - 20K 输出预留 - 20K buffer）。
      contextWindowSize: 32_000,
      tools,
      todos: [],
      mode: "default",
      mcpSource: {
        buildInjection: (sessionLoaded) => ({
          effectiveLoaded: new Set(sessionLoaded),
          injection: {
            deferredEntries: [
              entry({ fullName: "mcp__s__unloaded", description: "not loaded yet" }),
            ],
            instructions: "",
          },
        }),
      },
      loadedMcpTools: new Set(["mcp__s__loaded"]),
    });

    // 前置条件：确实发生了裁剪（否则本测试没有覆盖到穿越路径）。
    expect(input.meta.wasTrimmed).toBe(true);

    const names = input.tools.map((t) => t.name);
    // 已加载工具穿越裁剪存活，仍以完整 schema 导出。
    expect(names).toContain("mcp__s__loaded");
    // 未加载工具不导出（与是否裁剪无关，由 sessionLoaded 决定）。
    expect(names).not.toContain("mcp__s__unloaded");
    expect(names).toContain("read_file");
  });

  it("裁剪后尾消息只列未加载工具，不再列已加载工具", () => {
    const tools = registryWithTools();
    const input = assembleModelInput({
      staticSystemPrompt: staticSys(),
      history: longHistory(),
      contextWindowSize: 32_000,
      tools,
      todos: [],
      mode: "default",
      mcpSource: {
        buildInjection: (sessionLoaded) => ({
          effectiveLoaded: new Set(sessionLoaded),
          injection: {
            deferredEntries: [
              entry({ fullName: "mcp__s__unloaded", description: "not loaded yet" }),
            ],
            instructions: "",
          },
        }),
      },
      loadedMcpTools: new Set(["mcp__s__loaded"]),
    });

    expect(input.meta.wasTrimmed).toBe(true);
    expect(input.meta.injectedDynamicSections).toContain("mcp");

    const text = tailText(input.messages);
    // 延迟清单里有未加载工具。
    expect(text).toContain("mcp__s__unloaded");
    // 已加载工具不应再出现在延迟清单里（它已经实体化，无需 tool_search）。
    expect(text).not.toContain("mcp__s__loaded");
  });

  it("防御：loadedSet 里已不在注册表的名字被容错跳过，不导出也不污染清单", () => {
    const tools = registryWithTools();
    // 模拟 buildInjection 的真实容错语义：只把"仍在注册表"的名字放进 effectiveLoaded。
    // 这里用一个了解注册表现存 deferred 名字的 fake source 复刻 registry.buildInjection 的过滤。
    const liveNames = new Set(
      tools.listDeferred().map((t) => t.name),
    );
    const input = assembleModelInput({
      staticSystemPrompt: staticSys(),
      history: [userMsg("hi")],
      contextWindowSize: 1_000_000,
      tools,
      todos: [],
      mode: "default",
      mcpSource: {
        buildInjection: (sessionLoaded) => {
          const effectiveLoaded = new Set<string>();
          for (const name of sessionLoaded) if (liveNames.has(name)) effectiveLoaded.add(name);
          return {
            effectiveLoaded,
            injection: {
              deferredEntries: [
                entry({ fullName: "mcp__s__unloaded", description: "not loaded yet" }),
              ],
              instructions: "",
            },
          };
        },
      },
      // 含一个已随 server 注销而消失的陈旧名字。
      loadedMcpTools: new Set(["mcp__s__loaded", "mcp__vanished__gone"]),
    });

    const names = input.tools.map((t) => t.name);
    expect(names).toContain("mcp__s__loaded");
    // 陈旧名字既不在注册表里，就绝不能导出 schema。
    expect(names).not.toContain("mcp__vanished__gone");
    // 尾清单也不列出它。
    const text = tailText(input.messages);
    expect(text).not.toContain("mcp__vanished__gone");
  });
});

/**
 * repl-v2 纯函数层测试：事件 → 文本块表、斜杠命令解析、权限应答解析。
 * readline 交互不进自动化（走规格 §14.3 手工 dogfood），可测的逻辑全部收口在 render.ts。
 */
import { describe, expect, it } from "vitest";
import {
  describeError,
  HELP_TEXT,
  parsePermissionAnswer,
  parseSlashCommand,
  PERMISSION_QUESTION,
  renderEvent,
  type RenderedChunk,
} from "../../../src/entrypoints/repl-v2/render.js";

/** 断言整行块（带换行）的文本序列。 */
function lines(chunks: RenderedChunk[]): string[] {
  return chunks.filter((c) => c.trailingNewline).map((c) => c.text);
}

describe("v2 repl renderEvent 投影事件渲染", () => {
  it("turn 生命周期：开始分隔线、完成/中断/错误各有终态行", () => {
    expect(lines(renderEvent("turnStarted", { turnId: "turn-3" }))).toEqual(["── turn-3 ──"]);
    expect(lines(renderEvent("turnComplete", { turnId: "turn-3", reason: "normal" }))).toEqual([
      "✓ turn-3 完成",
    ]);
    expect(lines(renderEvent("turnComplete", { turnId: "turn-3", reason: "step-limit" }))).toEqual([
      "✓ turn-3 完成（达到步数上限，harness 截断）",
    ]);
    expect(lines(renderEvent("turnAborted", { turnId: "turn-2" }))).toEqual(["⊘ turn-2 已中断"]);
    // β2 起 error 是发射点归一化后的 {name,message}（WS 导线 JSON 安全形状）。
    expect(
      lines(
        renderEvent("turnError", {
          turnId: "turn-1",
          error: { name: "Error", message: "炸了" },
        }),
      ),
    ).toEqual(["✗ turn-1 出错：炸了"]);
  });

  it("textDelta：流式片段不带换行，多片在同一行拼接", () => {
    const chunks = renderEvent("textDelta", { text: "你好" });
    expect(chunks).toEqual([{ text: "你好", trailingNewline: false }]);
  });

  it("toolCallStarted：三角标记 + 工具名整行，不展示入参", () => {
    expect(
      lines(renderEvent("toolCallStarted", { toolCallId: "tc-1", name: "read_file" })),
    ).toEqual(["▶ read_file"]);
  });

  it("toolCallFinished：成功 ✓ / 失败 ✗，后缀正文规模；畸形 payload 不抛错", () => {
    expect(
      lines(
        renderEvent("toolCallFinished", {
          toolCallId: "tc-1",
          name: "read_file",
          isError: false,
          outputBytes: 42,
          redacted: false,
          truncated: false,
        }),
      ),
    ).toEqual(["✓ read_file（42 bytes）"]);
    expect(
      lines(
        renderEvent("toolCallFinished", {
          toolCallId: "tc-2",
          name: "bash",
          isError: true,
          outputBytes: 12,
          redacted: false,
          truncated: false,
        }),
      ),
    ).toEqual(["✗ bash（12 bytes）"]);
    // UI 边界容忍：缺字段时按 0/成功缺省成句，不炸 REPL。
    expect(lines(renderEvent("toolCallFinished", {}))).toEqual(["✓ （0 bytes）"]);
  });

  it("usage：三档 token 用量整行输出", () => {
    expect(
      lines(renderEvent("usage", { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })),
    ).toEqual(["  token 用量：输入 10 / 输出 5 / 合计 15"]);
  });

  it("statusChanged：只有 aborting 发声，其余状态静默避免与专门事件重复", () => {
    expect(renderEvent("statusChanged", { state: "running" })).toEqual([]);
    expect(renderEvent("statusChanged", { state: "done" })).toEqual([]);
    // β2：waiting_permission 也走静默——权限问句本身由 permissionRequested 事件发声，
    // REPL 的 SIGINT 只认 running，挂起态 Ctrl+C 走退出路径而不是 abortTurn。
    expect(renderEvent("statusChanged", { state: "waiting_permission" })).toEqual([]);
    expect(lines(renderEvent("statusChanged", { state: "aborting" }))).toEqual([
      "⏳ 正在中断当前 turn…",
    ]);
  });

  it("权限询问：插件名与 hash 前 12 位入文，requestId 可追溯", () => {
    const hash = "a".repeat(64);
    expect(
      lines(renderEvent("permissionRequested", { requestId: "perm-1", kind: "plugin_trust", plugin: "diy", hash })),
    ).toEqual([`⚠ 插件信任请求：diy（产物 ${hash.slice(0, 12)}…，请求 perm-1）`]);
  });

  it("权限询问：tool_confirm 按风险级别渲染三行（标题/详情各自成行）", () => {
    expect(
      lines(
        renderEvent("permissionRequested", {
          requestId: "perm-7",
          kind: "tool_confirm",
          tool: "bash",
          risk: "workspace_write",
          title: "工具 bash 请求授权（工作区写入）",
          detail: '{"command":"rm -rf build"}',
        }),
      ),
    ).toEqual([
      "⚠ 工具授权请求：bash（工作区写入，请求 perm-7）",
      "  工具 bash 请求授权（工作区写入）",
      '  {"command":"rm -rf build"}',
    ]);

    // 联网级文案标注"每次必问"，与权限针的不可降级语义在 UI 上对齐。
    expect(
      lines(
        renderEvent("permissionRequested", {
          requestId: "perm-8",
          kind: "tool_confirm",
          tool: "bash",
          risk: "network_or_external",
          title: "t",
          detail: "d",
        }),
      )[0],
    ).toContain("联网/外部状态（每次必问）");
  });

  it("装配事件：装载/卸载/失败/拒绝四态，name 缺省也能成句", () => {
    expect(lines(renderEvent("pluginLoaded", { name: "p1", ref: "file:p1" }))).toEqual([
      "✓ 已装载插件 p1（file:p1）",
    ]);
    expect(lines(renderEvent("pluginUnloaded", { name: "p1", ref: "file:p1" }))).toEqual([
      "⊘ 已卸载插件 p1",
    ]);
    expect(lines(renderEvent("pluginLoadError", { name: "p1", message: "构建失败" }))).toEqual([
      "✗ 插件装载失败（p1）：构建失败",
    ]);
    expect(lines(renderEvent("pluginLoadError", { message: "清单语法错" }))).toEqual([
      "✗ 插件装载失败：清单语法错",
    ]);
    expect(lines(renderEvent("pluginTrustDenied", { name: "p1", message: "用户拒绝" }))).toEqual([
      "⊘ 拒绝信任（p1）：用户拒绝",
    ]);
  });

  it("pluginList：表头带 requestId 与总数，每行含资源数，顺序即装载序", () => {
    const out = lines(
      renderEvent("pluginList", {
        requestId: "req-1",
        plugins: [
          { name: "plugin-loader", effects: [{}, {}] },
          { name: "core-zang", effects: [{}] },
        ],
      }),
    );
    expect(out).toEqual([
      "插件清单（请求 req-1，共 2 个，装载序）：",
      "  - plugin-loader（2 项托管资源）",
      "  - core-zang（1 项托管资源）",
    ]);
  });

  it("configResult：按键展开；空值显式提示（空）", () => {
    expect(
      lines(renderEvent("configResult", { requestId: "r1", values: { model: "m-1", n: 2 } })),
    ).toEqual(["配置查询结果（请求 r1）：", '  model = "m-1"', "  n = 2"]);
    expect(lines(renderEvent("configResult", { requestId: "r2", values: {} }))).toEqual([
      "配置查询结果（请求 r2）：",
      "  （空）",
    ]);
    expect(lines(renderEvent("configChanged", { namespace: "llm" }))).toEqual([
      "• 配置变更：namespace=llm",
    ]);
  });

  it("userMessageStarted 静默不渲染：用户原文已由 readline 输入时回显，重复渲染会双显", () => {
    expect(renderEvent("userMessageStarted", { turnId: "turn-1", text: "你好" })).toEqual([]);
  });

  it("未知事件与畸形 payload 不抛错（UI 边界容忍，前向兼容）", () => {
    expect(renderEvent("futureEvent", { anything: true })).toEqual([]);
    expect(renderEvent("textDelta", null)).toEqual([{ text: "", trailingNewline: false }]);
    expect(lines(renderEvent("turnStarted", "畸形"))).toEqual(["──  ──"]);
    expect(lines(renderEvent("pluginList", { requestId: "x" }))).toEqual([
      "插件清单（请求 x，共 0 个，装载序）：",
    ]);
  });

  it("describeError：Error 取 message，其余 String 化", () => {
    expect(describeError(new Error("msg"))).toBe("msg");
    expect(describeError("字符串错误")).toBe("字符串错误");
    expect(describeError(42)).toBe("42");
  });
});

describe("v2 repl parseSlashCommand 斜杠命令", () => {
  it("非斜杠输入与空串返回 null，按普通消息处理；首尾空白先 trim", () => {
    expect(parseSlashCommand("你好")).toBeNull();
    expect(parseSlashCommand("")).toBeNull();
    expect(parseSlashCommand("   ")).toBeNull();
    // 前导空白被 trim，斜杠命令仍然成立（用户多敲空格不该让命令变成消息）。
    expect(parseSlashCommand("  /plugins list")).toEqual({ kind: "pluginsList" });
  });

  it("帮助与退出的别名（含大小写不敏感）", () => {
    expect(parseSlashCommand("/help")).toEqual({ kind: "help" });
    expect(parseSlashCommand("/?")).toEqual({ kind: "help" });
    expect(parseSlashCommand("/EXIT")).toEqual({ kind: "exit" });
    expect(parseSlashCommand("/quit")).toEqual({ kind: "exit" });
  });

  it("/plugins：缺省与 list 等价，reload/mount/unmount 带名，缺名给用法错误", () => {
    expect(parseSlashCommand("/plugins")).toEqual({ kind: "pluginsList" });
    expect(parseSlashCommand("/plugins list")).toEqual({ kind: "pluginsList" });
    expect(parseSlashCommand("/plugins reload diy-marker")).toEqual({
      kind: "pluginsReload",
      name: "diy-marker",
    });
    // β3 新增两个生命周期子命令，与 reload 同型解析。
    expect(parseSlashCommand("/plugins mount diy-marker")).toEqual({
      kind: "pluginsMount",
      name: "diy-marker",
    });
    expect(parseSlashCommand("/plugins UNMOUNT Diy-Marker")).toEqual({
      kind: "pluginsUnmount",
      name: "Diy-Marker",
    });
    const bad = parseSlashCommand("/plugins reload");
    expect(bad?.kind).toBe("usageError");
    // 三个带名子命令缺名都是用法错误，用法串要列全四种形态。
    expect(parseSlashCommand("/plugins mount")?.kind).toBe("usageError");
    expect(parseSlashCommand("/plugins unmount")?.kind).toBe("usageError");
    const usage = parseSlashCommand("/plugins mount");
    if (usage?.kind === "usageError") {
      expect(usage.message).toContain("mount");
      expect(usage.message).toContain("unmount");
    }
    expect(parseSlashCommand("/plugins frobnicate")?.kind).toBe("usageError");
  });

  it("β4：join/leave 带名解析，缺名给用法错误", () => {
    expect(parseSlashCommand("/plugins join demo")).toEqual({
      kind: "pluginsJoin",
      name: "demo",
    });
    expect(parseSlashCommand("/plugins LEAVE Demo-Part")).toEqual({
      kind: "pluginsLeave",
      name: "Demo-Part",
    });
    expect(parseSlashCommand("/plugins join")?.kind).toBe("usageError");
  });

  it("β4：/assembly 三子命令与非法模板拒绝", () => {
    expect(parseSlashCommand("/assembly validate")).toEqual({ kind: "assemblyValidate" });
    expect(parseSlashCommand("/assembly templates")).toEqual({ kind: "assemblyTemplates" });
    expect(parseSlashCommand("/assembly apply empty")).toEqual({
      kind: "assemblyApply",
      template: "empty",
    });
    expect(parseSlashCommand("/assembly apply builtin-body")).toEqual({
      kind: "assemblyApply",
      template: "builtin-body",
    });
    expect(parseSlashCommand("/assembly apply nope")?.kind).toBe("usageError");
    expect(parseSlashCommand("/assembly")?.kind).toBe("usageError");
  });

  it("未知斜杠命令保留原文，由 REPL 提示", () => {
    expect(parseSlashCommand("/frobnicate x y")).toEqual({ kind: "unknown", raw: "/frobnicate x y" });
  });

  it("帮助正文覆盖全部命令与 Ctrl+C 中断语义", () => {
    expect(HELP_TEXT).toContain("/plugins list");
    expect(HELP_TEXT).toContain("/plugins reload");
    expect(HELP_TEXT).toContain("/plugins mount");
    expect(HELP_TEXT).toContain("/plugins unmount");
    expect(HELP_TEXT).toContain("/plugins join");
    expect(HELP_TEXT).toContain("/assembly validate");
    expect(HELP_TEXT).toContain("/assembly apply");
    expect(HELP_TEXT).toContain("/exit");
    expect(HELP_TEXT).toContain("Ctrl+C");
  });
});

describe("v2 repl parsePermissionAnswer 权限应答", () => {
  it("y 系 → allow-once，a 系 → allow-always，n 系与空串 → deny", () => {
    expect(parsePermissionAnswer("y")).toBe("allow-once");
    expect(parsePermissionAnswer("YES")).toBe("allow-once");
    expect(parsePermissionAnswer("a")).toBe("allow-always");
    expect(parsePermissionAnswer(" always ")).toBe("allow-always");
    expect(parsePermissionAnswer("n")).toBe("deny");
    expect(parsePermissionAnswer("no")).toBe("deny");
    expect(parsePermissionAnswer("")).toBe("deny");
    expect(parsePermissionAnswer("   ")).toBe("deny");
  });

  it("无法识别返回 undefined 由询问方重问，不猜测", () => {
    expect(parsePermissionAnswer("x")).toBeUndefined();
    expect(parsePermissionAnswer("yes please")).toBeUndefined();
  });

  it("问句文本单点维护，包含三种选项与默认值说明", () => {
    expect(PERMISSION_QUESTION).toContain("y");
    expect(PERMISSION_QUESTION).toContain("a");
    expect(PERMISSION_QUESTION).toContain("N");
  });
});

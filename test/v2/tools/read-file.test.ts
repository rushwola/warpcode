/**
 * read_file 参考工具插件单测（α3 M6）。
 *
 * 经真实内核装配（projection 宿主 + 真实 workspace 脏腑 + 工具插件），preheat 后从
 * 快照定位器取 tool:read_file 实例，直接调 execute——工具的全部 harness 接触面就是
 * ToolExecuteContext，不跑整条工具脉（脉的编排由 tool-meridian 自己的测试覆盖）。
 */
import { mkdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { makeKernelHarness } from "../support/kernel-harness.js";
import { makeTmpWorkspace } from "../support/tmp-workspace.js";
import { createWorkspaceZang } from "../../../src/v2/plugins/core-zang/workspace.js";
import type { WorkspaceZang } from "../../../src/v2/plugins/core-zang/workspace.js";
import { createReadFileToolPlugin } from "../../../src/v2/plugins/tools/read-file/index.js";
import type {
  ToolDefinition,
  ToolExecuteContext,
} from "../../../src/v2/plugins/tool-meridian/types.js";

/** 装配最小人体并返回可直接执行的工具实例 + 清理句柄。 */
async function mountReadFileTool(): Promise<{
  tool: ToolDefinition;
  execCtx: ToolExecuteContext;
  cleanup: () => Promise<void>;
}> {
  const ws = makeTmpWorkspace();
  const { kernel, host } = await makeKernelHarness();

  await kernel.mount(
    kernel.createPlugin("test-workspace", (ctx) => {
      ctx.service("workspace", createWorkspaceZang({ root: ws.dir }));
    }),
  );
  const plugin = createReadFileToolPlugin();
  expect(plugin.name).toBe("tool-read-file");
  await kernel.mount(plugin);

  // inject:["workspace"] 的拓扑构造：preheat 工具键即连带构造 workspace。
  await kernel.preheat("tool:read_file");
  const handle = kernel.snapshot();
  const tool = handle.zang["tool:read_file"] as ToolDefinition;

  const execCtx: ToolExecuteContext = {
    signal: new AbortController().signal,
    zang: handle.zang,
    turnId: "turn-read-file",
  };

  return {
    tool,
    execCtx,
    async cleanup() {
      handle.release();
      await kernel.unmount(host).catch(() => {});
      ws.cleanup();
    },
  };
}

describe("v2 参考工具 read_file", () => {
  it("普通文件：返回全文，metadata 带 path/真实字节数/truncated=false，声明只读无 classify", async () => {
    const { tool, execCtx, cleanup } = await mountReadFileTool();
    try {
      expect(tool.readOnly).toBe(true);
      expect(tool.classify).toBeUndefined();
      // schema 与 v1 逐字一致（required + additionalProperties:false）。
      expect(tool.inputSchema).toMatchObject({
        type: "object",
        required: ["path"],
        additionalProperties: false,
      });

      // 通过 workspace 脏腑落一个文件，保证工具走的是同一条 v1 安全边界。
      const workspace = execCtx.zang.workspace as WorkspaceZang;
      await workspace.writeText("note.txt", "hello 经络");

      const result = await tool.execute(execCtx, { path: "note.txt" });

      expect(result.isError).toBeUndefined();
      expect(result.content).toBe("hello 经络");
      expect(result.metadata).toEqual({
        path: "note.txt",
        sizeBytes: Buffer.byteLength("hello 经络", "utf8"),
        truncated: false,
      });
    } finally {
      await cleanup();
    }
  });

  it("大文件：正文头部带 v1 同款截断说明，metadata.truncated=true 且 sizeBytes 为真实大小", async () => {
    const { tool, execCtx, cleanup } = await mountReadFileTool();
    try {
      const workspace = execCtx.zang.workspace as WorkspaceZang;
      const full = "y".repeat(200_001);
      await workspace.writeText("big.txt", full);

      const result = await tool.execute(execCtx, { path: "big.txt" });

      expect(result.metadata).toMatchObject({ truncated: true, sizeBytes: 200_001 });
      // 文案逐字对齐 v1 read-file.ts，模型据此知道拿到的不是全文。
      expect(result.content.startsWith(
        "File truncated: showing first 200000 bytes of 200001.\n",
      )).toBe(true);
      expect(result.content.endsWith("y".repeat(200_000))).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it("目录路径：v1 WarpcodeError 原样透出（由 guardedExecute 段在生产链路归一化）", async () => {
    const { tool, execCtx, cleanup } = await mountReadFileTool();
    try {
      const workspace = execCtx.zang.workspace as WorkspaceZang;
      // workspace 脏腑没有 mkdir 通道，直接在 tmp 根内建目录，再让 v1 读取链路拒绝它。
      mkdirSync(`${workspace.root}/a-dir`);

      await expect(tool.execute(execCtx, { path: "a-dir" })).rejects.toThrow(
        /Path is a directory/,
      );
    } finally {
      await cleanup();
    }
  });

  it("路径越界：WorkspacePathError 透出，工具层不吞安全异常", async () => {
    const { tool, execCtx, cleanup } = await mountReadFileTool();
    try {
      await expect(tool.execute(execCtx, { path: "../outside.txt" })).rejects.toMatchObject({
        name: "WorkspacePathError",
      });
    } finally {
      await cleanup();
    }
  });

  it("入参校验：空/非字符串 path 抛 v1 同款文案，数组入参不被当对象接受", async () => {
    const { tool, execCtx, cleanup } = await mountReadFileTool();
    try {
      await expect(tool.execute(execCtx, { path: "  " })).rejects.toThrow(
        /read_file requires a non-empty string path/,
      );
      await expect(tool.execute(execCtx, { path: 42 })).rejects.toThrow(
        /read_file requires a non-empty string path/,
      );
      await expect(tool.execute(execCtx, ["nope"])).rejects.toThrow(
        /read_file requires a non-empty string path/,
      );
    } finally {
      await cleanup();
    }
  });
});

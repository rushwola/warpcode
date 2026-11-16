/**
 * bash 参考工具插件单测（α3 M6）。
 *
 * 两层驱动：
 * - 假 shell 脏腑（纯内存记录入参）：覆盖分级折叠、超时钳制、正文模板与 isError 规则，
 *   这些断言不需要真实子进程，跑得快且稳定；
 * - 真实 shell 脏腑 + 假 ShellProvider（spawn 仍是真进程）：验证工具把 cwd/signal/timeout
 *   正确接通进程编排，非零退出/超时/中断的端到端语义不被模板层吃掉。
 */
import { describe, expect, it } from "vitest";
import type { ShellProvider } from "../../../src/shell/shell-provider.js";
import { makeKernelHarness } from "../support/kernel-harness.js";
import { makeTmpWorkspace } from "../support/tmp-workspace.js";
import { createWorkspaceZang } from "../../../src/v2/plugins/core-zang/workspace.js";
import { createShellZang } from "../../../src/v2/plugins/core-zang/shell.js";
import type {
  ShellExecOptions,
  ShellExecResult,
  ShellZang,
} from "../../../src/v2/plugins/core-zang/shell.js";
import { createBashToolPlugin } from "../../../src/v2/plugins/tools/bash/index.js";
import type {
  ToolDefinition,
  ToolExecuteContext,
} from "../../../src/v2/plugins/tool-meridian/types.js";

const OK_RESULT: ShellExecResult = {
  exitCode: 0,
  signal: null,
  stdout: "",
  stderr: "",
  timedOut: false,
  cancelled: false,
};

/** 记录每次 exec 入参的假 shell；结果可按用例覆写。 */
function fakeShell(initial: Partial<ShellExecResult> = {}) {
  const calls: Array<{ command: string; opts: ShellExecOptions }> = [];
  let next: Partial<ShellExecResult> = initial;
  const shell: ShellZang = {
    async exec(command, opts) {
      calls.push({ command, opts: opts ?? {} });
      return { ...OK_RESULT, ...next };
    },
  };
  return {
    shell,
    calls,
    setNext(patch: Partial<ShellExecResult>) {
      next = patch;
    },
  };
}

/** 假 ShellProvider：shellPath 指向真实 shell，树杀走负 pid 进程组（与 shell.test 同形）。 */
function makeFakeProvider() {
  const provider: ShellProvider = {
    type: "bash",
    shellPath: process.env.SHELL || "/bin/bash",
    getSpawnArgs: (cmd) => ["-c", cmd],
    buildChildEnv: (env) => env,
    terminateProcessTree: (pid) => {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        /* 进程可能已退出 */
      }
    },
    toShellPath: (p) => p,
    toHostPath: (p) => p,
  };
  return provider;
}

interface MountedBash {
  tool: ToolDefinition;
  execCtx: ToolExecuteContext;
  cleanup: () => Promise<void>;
}

/**
 * 真进程装配：shell 脏腑用生产工厂（假 ShellProvider + 真实 spawn）。
 * 注意 inject 必须与 core-zang 生产注册一致——shell 工厂构造期同步读 workspace，
 * 缺了 inject 拓扑保证就会在 preheat 工具键时撞上"脏腑尚未构造"。
 */
async function mountRealBash(): Promise<{
  tool: ToolDefinition;
  zang: MountedBash["execCtx"]["zang"];
  cleanup: () => Promise<void>;
}> {
  const ws = makeTmpWorkspace();
  const { kernel, host } = await makeKernelHarness();
  await kernel.mount(
    kernel.createPlugin("test-real-services", (ctx) => {
      ctx.service("workspace", createWorkspaceZang({ root: ws.dir }));
      ctx.service("shell", createShellZang({ provider: makeFakeProvider() }), {
        inject: ["workspace"],
      });
    }),
  );
  await kernel.mount(createBashToolPlugin());
  await kernel.preheat("tool:bash");
  const handle = kernel.snapshot();
  return {
    tool: handle.zang["tool:bash"] as ToolDefinition,
    zang: handle.zang,
    async cleanup() {
      handle.release();
      await kernel.unmount(host).catch(() => {});
      ws.cleanup();
    },
  };
}

/** 装配 workspace + shell（可注入假/真 shell 脏腑）+ bash 工具插件。 */
async function mountBash(shell: ShellZang): Promise<MountedBash> {
  const ws = makeTmpWorkspace();
  const { kernel, host } = await makeKernelHarness();

  await kernel.mount(
    kernel.createPlugin("test-services", (ctx) => {
      ctx.service("workspace", createWorkspaceZang({ root: ws.dir }));
      ctx.service("shell", () => shell);
    }),
  );
  const plugin = createBashToolPlugin();
  expect(plugin.name).toBe("tool-bash");
  await kernel.mount(plugin);

  await kernel.preheat("tool:bash");
  const handle = kernel.snapshot();
  const tool = handle.zang["tool:bash"] as ToolDefinition;
  const execCtx: ToolExecuteContext = {
    signal: new AbortController().signal,
    zang: handle.zang,
    turnId: "turn-bash",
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

describe("v2 参考工具 bash", () => {
  it("工具形状：非只读、带 classify/describeConfirm，schema 与 v1 一致", async () => {
    const fake = fakeShell();
    const mounted = await mountBash(fake.shell);
    try {
      expect(mounted.tool.name).toBe("bash");
      expect(mounted.tool.readOnly).toBe(false);
      expect(typeof mounted.tool.classify).toBe("function");
      expect(typeof mounted.tool.describeConfirm).toBe("function");
      expect(mounted.tool.inputSchema).toMatchObject({
        type: "object",
        required: ["command"],
        additionalProperties: false,
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("classify：v1 五级折叠为工具脉四级，test_or_build 并入 workspace_write", async () => {
    const fake = fakeShell();
    const { tool, cleanup } = await mountBash(fake.shell);
    try {
      const classify = (command: string) => tool.classify!({ command });
      expect(classify("git status")).toBe("read_only");
      expect(classify("npm test")).toBe("workspace_write"); // 折叠点
      expect(classify("touch foo.txt")).toBe("workspace_write");
      expect(classify("curl https://example.com")).toBe("network_or_external");
      expect(classify("rm -rf /")).toBe("dangerous");
      // 连接符取最高级：test 段不能掩盖联网段。
      expect(classify("npm test && curl https://example.com")).toBe("network_or_external");
      // 畸形入参保守按 workspace_write，绝不默认只读。
      expect(tool.classify!({})).toBe("workspace_write");
      expect(tool.classify!(["rm -rf /"])).toBe("workspace_write");
    } finally {
      await cleanup();
    }
  });

  it("describeConfirm：标题简短、详情含完整命令，自定义超时附注毫秒数", async () => {
    const fake = fakeShell();
    const { tool, cleanup } = await mountBash(fake.shell);
    try {
      const plain = tool.describeConfirm!({ command: "ls -la" });
      expect(plain.title).toContain("bash");
      expect(plain.detail).toBe("$ ls -la");

      const withTimeout = tool.describeConfirm!({ command: "sleep 1", timeoutMs: 500 });
      expect(withTimeout.detail).toContain("$ sleep 1");
      expect(withTimeout.detail).toContain("500ms");
    } finally {
      await cleanup();
    }
  });

  it("正常执行：cwd 固定 workspace root、signal 透传，英文模板正文与 metadata 齐全", async () => {
    const fake = fakeShell({ stdout: "hello", stderr: "warn" });
    const mounted = await mountBash(fake.shell);
    try {
      const result = await mounted.tool.execute(mounted.execCtx, { command: "echo hello" });

      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0].command).toBe("echo hello");
      expect(fake.calls[0].opts.cwd).toBe((mounted.execCtx.zang.workspace as { root: string }).root);
      expect(fake.calls[0].opts.signal).toBe(mounted.execCtx.signal);
      // 缺省超时 120s 由工具层钳入。
      expect(fake.calls[0].opts.timeoutMs).toBe(120_000);

      expect(result.isError).toBeUndefined();
      // 模板对齐 v1 formatContent："STDOUT:" 与流正文是两个独立数组元素（各占一行）。
      expect(result.content).toBe(
        [
          "Command: echo hello",
          "Exit code: 0",
          "",
          "STDOUT:",
          "hello",
          "",
          "STDERR:",
          "warn",
        ].join("\n"),
      );
      expect(result.metadata).toMatchObject({
        command: "echo hello",
        timeoutMs: 120_000,
        exitCode: 0,
        timedOut: false,
        cancelled: false,
      });
    } finally {
      await mounted.cleanup();
    }
  });

  it("空流渲染 (empty)；非零退出码不是 isError（verify loop 正常反馈）", async () => {
    const fake = fakeShell({ exitCode: 7 });
    const mounted = await mountBash(fake.shell);
    try {
      const result = await mounted.tool.execute(mounted.execCtx, { command: "exit 7" });

      expect(result.isError).toBeUndefined();
      expect(result.content).toContain("Exit code: 7");
      // 空流占位符独占一行（v1 模板："STDOUT:" 之后换行接 "(empty)"）。
      expect(result.content).toMatch(/STDOUT:\n\(empty\)/);
      expect(result.content).toMatch(/STDERR:\n\(empty\)/);
      expect(result.metadata).toMatchObject({ exitCode: 7 });
    } finally {
      await mounted.cleanup();
    }
  });

  it("信号终止：正文带 Signal 行，仍不是错误", async () => {
    const fake = fakeShell({ exitCode: null, signal: "SIGTERM" });
    const mounted = await mountBash(fake.shell);
    try {
      const result = await mounted.tool.execute(mounted.execCtx, { command: "kill -TERM $$" });
      expect(result.isError).toBeUndefined();
      expect(result.content).toContain("Exit code: null");
      expect(result.content).toContain("Signal: SIGTERM");
    } finally {
      await mounted.cleanup();
    }
  });

  it("超时：isError=true，正文标注超时毫秒数", async () => {
    const fake = fakeShell({ timedOut: true, exitCode: null, stdout: "partial" });
    const mounted = await mountBash(fake.shell);
    try {
      const result = await mounted.tool.execute(mounted.execCtx, {
        command: "sleep 999",
        timeoutMs: 30_000,
      });
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Command timed out after 30000ms.");
      expect(result.content).toMatch(/STDOUT:\npartial/);
      expect(result.metadata).toMatchObject({ timedOut: true, timeoutMs: 30_000 });
    } finally {
      await mounted.cleanup();
    }
  });

  it("用户中断：cancelled 文案且不是 isError（中断是生命周期事件，不是工具失败）", async () => {
    const fake = fakeShell({ cancelled: true, exitCode: null });
    const mounted = await mountBash(fake.shell);
    try {
      const result = await mounted.tool.execute(mounted.execCtx, { command: "sleep 999" });
      expect(result.isError).toBeUndefined();
      expect(result.content).toContain("Command cancelled by user.");
      expect(result.metadata).toMatchObject({ cancelled: true });
    } finally {
      await mounted.cleanup();
    }
  });

  it("spawn 失败：单行失败正文 + isError，metadata 带 spawnError", async () => {
    const fake = fakeShell({ spawnError: "spawn bad-shell ENOENT", exitCode: null });
    const mounted = await mountBash(fake.shell);
    try {
      const result = await mounted.tool.execute(mounted.execCtx, { command: "whatever" });
      expect(result.isError).toBe(true);
      expect(result.content).toBe("Command failed to start: spawn bad-shell ENOENT");
      expect(result.metadata).toMatchObject({ spawnError: "spawn bad-shell ENOENT" });
    } finally {
      await mounted.cleanup();
    }
  });

  it("超时钳制：超上限夹紧 600s、缺省 120s、非法值抛错且不触达 shell", async () => {
    const fake = fakeShell();
    const mounted = await mountBash(fake.shell);
    try {
      await mounted.tool.execute(mounted.execCtx, { command: "a", timeoutMs: 999_999 });
      expect(fake.calls[0].opts.timeoutMs).toBe(600_000);

      await mounted.tool.execute(mounted.execCtx, { command: "b" });
      expect(fake.calls[1].opts.timeoutMs).toBe(120_000);

      for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "10000"]) {
        await expect(
          mounted.tool.execute(mounted.execCtx, { command: "c", timeoutMs: bad as number }),
        ).rejects.toThrow(/bash timeoutMs must be a positive finite number/);
      }
      // 非法超时在工具层就抛错，shell 脏腑一次都没被调用（只有前两次成功调用）。
      expect(fake.calls).toHaveLength(2);
    } finally {
      await mounted.cleanup();
    }
  });

  it("入参校验：空/非字符串命令抛 v1 同款文案", async () => {
    const fake = fakeShell();
    const mounted = await mountBash(fake.shell);
    try {
      await expect(mounted.tool.execute(mounted.execCtx, { command: "  " })).rejects.toThrow(
        /bash requires a non-empty string command/,
      );
      await expect(mounted.tool.execute(mounted.execCtx, { command: 42 })).rejects.toThrow(
        /bash requires a non-empty string command/,
      );
      expect(fake.calls).toHaveLength(0);
    } finally {
      await mounted.cleanup();
    }
  });

  it("真进程集成：非零退出端到端不是 isError，正文含真实退出码", async () => {
    const { tool, zang, cleanup } = await mountRealBash();
    try {
      const result = await tool.execute(
        { signal: new AbortController().signal, zang, turnId: "t-real-1" },
        { command: "echo out-of-band; exit 3" },
      );
      expect(result.isError).toBeUndefined();
      expect(result.content).toContain("Exit code: 3");
      expect(result.content).toContain("out-of-band");
    } finally {
      await cleanup();
    }
  });

  it("真进程集成：abort 透传树杀，cancelled 收口且不是 isError", async () => {
    const { tool, zang, cleanup } = await mountRealBash();
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      const result = await tool.execute(
        { signal: ac.signal, zang, turnId: "t-real-2" },
        { command: "sleep 30" },
      );
      expect(result.isError).toBeUndefined();
      expect(result.content).toContain("Command cancelled by user.");
      expect(result.metadata).toMatchObject({ cancelled: true });
    } finally {
      await cleanup();
    }
  }, 10_000);

  it("真进程集成：短超时端到端触发 timedOut 并标 isError", async () => {
    const { tool, zang, cleanup } = await mountRealBash();
    try {
      const result = await tool.execute(
        { signal: new AbortController().signal, zang, turnId: "t-real-3" },
        { command: "sleep 30", timeoutMs: 60 },
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Command timed out after 60ms.");
    } finally {
      await cleanup();
    }
  }, 10_000);
});

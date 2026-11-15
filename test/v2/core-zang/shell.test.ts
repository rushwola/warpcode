/**
 * shell 脏腑薄 exec：用假 ShellProvider 背真实 shell 验证进程编排。
 * 假 provider 只替换"选哪个 shell / 怎么杀进程树"的决策，spawn 仍是真实子进程。
 */
import { describe, expect, it } from "vitest";
import type { ShellProvider } from "../../../src/shell/shell-provider.js";
import { createShellZang } from "../../../src/v2/plugins/core-zang/shell.js";
import { construct } from "../support/kernel-harness.js";
import { makeTmpWorkspace } from "../support/tmp-workspace.js";

/** 假 ShellProvider：shellPath 指向真实 shell，terminate 记录调用并杀进程组。 */
function makeFakeProvider() {
  const terminated: number[] = [];
  const provider: ShellProvider = {
    type: "bash",
    shellPath: process.env.SHELL || "/bin/bash",
    getSpawnArgs: (cmd) => ["-c", cmd],
    buildChildEnv: (env) => env,
    terminateProcessTree: (pid) => {
      terminated.push(pid);
      // detached 子进程独立成组，负 pid 杀整组，复刻 v1 进程树终止语义。
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        /* 进程可能已退出 */
      }
    },
    toShellPath: (p) => p,
    toHostPath: (p) => p,
  };
  return { provider, terminated };
}

function make(provider: ShellProvider, root: string) {
  return construct(createShellZang({ provider }), { workspace: { root } });
}

describe("v2 shell 脏腑 薄 exec", () => {
  it("正常命令返回 exitCode 0 与 stdout", async () => {
    const ws = makeTmpWorkspace();
    try {
      const { provider } = makeFakeProvider();
      const shell = make(provider, ws.dir);
      const result = await shell.exec("echo hello-warpcode");
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toBe("hello-warpcode");
      expect(result.timedOut).toBe(false);
      expect(result.cancelled).toBe(false);
      expect(result.spawnError).toBeUndefined();
    } finally {
      ws.cleanup();
    }
  });

  it("非零退出码不 reject，交由调用方做 verify 判断", async () => {
    const ws = makeTmpWorkspace();
    try {
      const { provider } = makeFakeProvider();
      const shell = make(provider, ws.dir);
      const result = await shell.exec("exit 7");
      expect(result.exitCode).toBe(7);
    } finally {
      ws.cleanup();
    }
  });

  it("超时触发进程树终止并标记 timedOut", async () => {
    const ws = makeTmpWorkspace();
    try {
      const { provider, terminated } = makeFakeProvider();
      const shell = make(provider, ws.dir);
      const result = await shell.exec("sleep 30", { timeoutMs: 60 });
      expect(result.timedOut).toBe(true);
      expect(terminated.length).toBeGreaterThan(0);
    } finally {
      ws.cleanup();
    }
  }, 10_000);

  it("abort 信号走同一终止路径并标记 cancelled", async () => {
    const ws = makeTmpWorkspace();
    try {
      const { provider, terminated } = makeFakeProvider();
      const shell = make(provider, ws.dir);
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      const result = await shell.exec("sleep 30", { signal: ac.signal });
      expect(result.cancelled).toBe(true);
      expect(result.timedOut).toBe(false);
      expect(terminated.length).toBeGreaterThan(0);
    } finally {
      ws.cleanup();
    }
  }, 10_000);

  it("输出超过 64KB 被截断并带标记", async () => {
    const ws = makeTmpWorkspace();
    try {
      const { provider } = makeFakeProvider();
      const shell = make(provider, ws.dir);
      const result = await shell.exec('node -e "process.stdout.write(\'a\'.repeat(70000))"');
      expect(result.stdout.length).toBeLessThan(70000);
      expect(result.stdout).toContain("已截断");
    } finally {
      ws.cleanup();
    }
  });

  it("spawn 失败（不存在的 shell）以 spawnError 收口而非抛异常", async () => {
    const ws = makeTmpWorkspace();
    try {
      const badProvider: ShellProvider = {
        type: "bash",
        shellPath: "/nonexistent/warpcode-fake-shell",
        getSpawnArgs: (cmd) => ["-c", cmd],
        buildChildEnv: (env) => env,
        terminateProcessTree: () => {},
        toShellPath: (p) => p,
        toHostPath: (p) => p,
      };
      const shell = make(badProvider, ws.dir);
      const result = await shell.exec("echo x");
      expect(result.spawnError).toBeTruthy();
      expect(result.exitCode).toBeNull();
    } finally {
      ws.cleanup();
    }
  });

  it("非法 timeoutMs 直接抛错", async () => {
    const ws = makeTmpWorkspace();
    try {
      const { provider } = makeFakeProvider();
      const shell = make(provider, ws.dir);
      await expect(shell.exec("echo x", { timeoutMs: -1 })).rejects.toThrow(/timeoutMs/);
    } finally {
      ws.cleanup();
    }
  });
});

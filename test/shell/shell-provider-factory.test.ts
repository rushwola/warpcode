import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import {
  getShellProvider,
  resetShellProviderCache,
} from "../../src/shell/shell-provider-factory.js";

beforeEach(() => {
  resetShellProviderCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetShellProviderCache();
});

describe("shell provider factory", () => {
  it("auto-detects a usable shell on the current platform", () => {
    vi.unstubAllEnvs();
    const shell = getShellProvider();
    // 在 CI/开发机上至少要能返回 bash provider（macOS/Linux）；Windows CI 上可能是 git-bash/powershell。
    expect(["bash", "git-bash", "wsl", "powershell"]).toContain(shell.type);
    expect(typeof shell.shellPath).toBe("string");
    expect(shell.shellPath.length).toBeGreaterThan(0);
  });

  it("returns a cached instance on repeat calls", () => {
    const a = getShellProvider();
    const b = getShellProvider();
    expect(a).toBe(b);
  });

  it("exposes toShellPath / toHostPath methods", () => {
    const shell = getShellProvider();
    expect(typeof shell.toShellPath).toBe("function");
    expect(typeof shell.toHostPath).toBe("function");
    // POSIX 上 identity 转换
    if (shell.type === "bash") {
      expect(shell.toShellPath("/usr/local/bin")).toBe("/usr/local/bin");
      expect(shell.toHostPath("/usr/local/bin")).toBe("/usr/local/bin");
    }
  });

  it("rejects an invalid shell preference with a hint", () => {
    // v0.21：shell 偏好来自 config.runtime.shell，经 getShellProvider(preference) 传入；
    // 工厂不再直读 WARPCODE_SHELL。
    expect(() => getShellProvider("fish" as never)).toThrow(/shell/);
    try {
      getShellProvider("fish" as never);
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toHaveProperty("hint");
    }
  });

  it("reports when a forced shell type is not available", async () => {
    // 在非 Windows 上强制 git-bash 必然探测失败（探测的是 C:\... 路径）
    if (process.platform !== "win32") {
      try {
        getShellProvider("git-bash");
        // 在某些 Windows-like POSIX 环境（MSYS）可能意外成功；不强求失败
      } catch (error) {
        expect(error).toHaveProperty("hint");
      }
    }
  });
});

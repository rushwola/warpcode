import { describe, expect, it } from "vitest";

import { BashShellProvider } from "../src/shell/bash-shell-provider.js";

describe("BashShellProvider environment allowlist", () => {
  it("includes GH_TOKEN and GITHUB_TOKEN in allowlist (v0.10)", () => {
    // 直接构造一个 shell provider，验证 buildChildEnv 透传 GH 相关变量
    const provider = new BashShellProvider("/bin/bash");

    const env = {
      PATH: "/usr/bin",
      HOME: "/home/user",
      GH_TOKEN: "gho_test_token_123",
      GITHUB_TOKEN: "ghp_github_token_456",
      AGENT_LOOM_API_KEY: "secret-key-should-not-pass",
      OTHER_SECRET: "should-not-pass",
    };

    const childEnv = provider.buildChildEnv(env);

    expect(childEnv.PATH).toBe("/usr/bin");
    expect(childEnv.HOME).toBe("/home/user");
    // GH token 必须透传给子进程，否则 gh CLI 无法认证
    expect(childEnv.GH_TOKEN).toBe("gho_test_token_123");
    expect(childEnv.GITHUB_TOKEN).toBe("ghp_github_token_456");
    // harness 自己的密钥不应透传
    expect(childEnv.AGENT_LOOM_API_KEY).toBeUndefined();
    expect(childEnv.OTHER_SECRET).toBeUndefined();
  });

  it("does not require GH_TOKEN to be present (optional)", () => {
    const provider = new BashShellProvider("/bin/bash");
    const env = { PATH: "/usr/bin", HOME: "/home/user" };
    const childEnv = provider.buildChildEnv(env);
    expect(childEnv.GH_TOKEN).toBeUndefined();
    expect(childEnv.GITHUB_TOKEN).toBeUndefined();
    expect(childEnv.PATH).toBe("/usr/bin");
  });
});

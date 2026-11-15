/**
 * credentials 脏腑：环境变量优先、auth.json 兜底、两源皆空返 undefined。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createCredentialsZang } from "../../../src/v2/plugins/core-zang/credentials.js";
import { construct } from "../support/kernel-harness.js";
import { makeTmpWorkspace } from "../support/tmp-workspace.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("v2 credentials 脏腑 key 查找链", () => {
  it("环境变量优先于 auth.json", () => {
    const ws = makeTmpWorkspace();
    try {
      const authPath = join(ws.dir, "auth.json");
      // v1 readAuthFile 强制 0600，测试文件写后必须收敛权限否则读取直接报错。
      writeFileSync(
        authPath,
        JSON.stringify({ version: 1, credentials: { p1: { type: "api_key", key: "file-key" } } }),
      );
      chmodSync(authPath, 0o600);

      vi.stubEnv("WARPCODE_API_KEY_P1", "env-key");
      const zang = construct(createCredentialsZang({ authFilePath: authPath }));

      expect(zang.getApiKey("p1")).toBe("env-key");
    } finally {
      ws.cleanup();
    }
  });

  it("环境变量缺失时回退 auth.json 的 api_key", () => {
    const ws = makeTmpWorkspace();
    try {
      const authPath = join(ws.dir, "auth.json");
      writeFileSync(
        authPath,
        JSON.stringify({ version: 1, credentials: { p1: { type: "api_key", key: "file-key" } } }),
      );
      chmodSync(authPath, 0o600);

      const zang = construct(createCredentialsZang({ authFilePath: authPath }));
      expect(zang.getApiKey("p1")).toBe("file-key");
    } finally {
      ws.cleanup();
    }
  });

  it("provider id 的非字母数字字符在环境变量名中转下划线", () => {
    vi.stubEnv("WARPCODE_API_KEY_MY_PROVIDER_X", "mapped");
    const zang = construct(createCredentialsZang({ authFilePath: "/nonexistent/auth.json" }));
    expect(zang.getApiKey("my-provider.x")).toBe("mapped");
  });

  it("auth 文件不存在且无环境变量时返回 undefined", () => {
    const zang = construct(createCredentialsZang({ authFilePath: "/nonexistent/auth.json" }));
    expect(zang.getApiKey("ghost")).toBeUndefined();
  });

  it("auth.json 里是 oauth 等非 api_key 类型时返回 undefined", () => {
    const ws = makeTmpWorkspace();
    try {
      const authPath = join(ws.dir, "auth.json");
      writeFileSync(
        authPath,
        JSON.stringify({
          version: 1,
          credentials: { o1: { type: "oauth", accessToken: "t", serverUrl: "https://x" } },
        }),
      );
      chmodSync(authPath, 0o600);

      const zang = construct(createCredentialsZang({ authFilePath: authPath }));
      expect(zang.getApiKey("o1")).toBeUndefined();
    } finally {
      ws.cleanup();
    }
  });
});

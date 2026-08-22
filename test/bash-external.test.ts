/**
 * v1.2.2 bash-risk reference-aware 检查测试。
 *
 * 覆盖：
 * - 命令写入 reference absDir → dangerous
 * - 命令读 reference absDir → 不升级
 * - 命令完全不涉及 reference → 不升级
 * - allowedExternalRoots 为空时（无 reference 挂载）走原逻辑
 */
import { describe, expect, it } from "vitest";

import { classifyBashCommand } from "../src/tools/bash-risk.js";

describe("classifyBashCommand reference-aware (v1.2.2)", () => {
  const refRoots = ["/home/user/sdk", "/Users/me/.warpcode/repos/github.com/org/repo@main"];

  it("写 reference → dangerous", () => {
    expect(
      classifyBashCommand("echo modified > /home/user/sdk/foo.txt", { allowedExternalRoots: refRoots }),
    ).toBe("dangerous");
  });

  it("rsync 到 reference → dangerous", () => {
    expect(
      classifyBashCommand("rsync -a ./local/ /Users/me/.warpcode/repos/github.com/org/repo@main/", {
        allowedExternalRoots: refRoots,
      }),
    ).toBe("dangerous");
  });

  it("cat reference 文件 → 不升级（按内容分类）", () => {
    // cat 是 read_only，且命令不涉及写操作
    expect(
      classifyBashCommand("cat /home/user/sdk/README.md", { allowedExternalRoots: refRoots }),
    ).toBe("read_only");
  });

  it("ls reference → 不升级", () => {
    expect(
      classifyBashCommand("ls -la /home/user/sdk", { allowedExternalRoots: refRoots }),
    ).toBe("read_only");
  });

  it("完全不涉及 reference → 不升级", () => {
    expect(
      classifyBashCommand("echo hello > /tmp/foo.txt", { allowedExternalRoots: refRoots }),
    ).toBe("workspace_write");
  });

  it("allowedExternalRoots 为空时（默认）→ 不升级（兼容旧行为）", () => {
    expect(classifyBashCommand("echo modified > /home/user/sdk/foo.txt")).toBe("workspace_write");
  });

  it("git clone 写 reference → dangerous（升级覆盖 network_or_external）", () => {
    // git clone 单独是 network_or_external；但写到 reference 路径 → dangerous
    expect(
      classifyBashCommand(
        "git clone https://x.com/y.git /home/user/sdk",
        { allowedExternalRoots: refRoots },
      ),
    ).toBe("dangerous");
  });

  it("reference root 空字符串跳过", () => {
    expect(
      classifyBashCommand("echo x > /foo", { allowedExternalRoots: ["", "/home/user/sdk"] }),
    ).toBe("workspace_write");
  });
});
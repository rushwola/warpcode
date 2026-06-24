import { describe, expect, it } from "vitest";

import { classifyBashCommand } from "../src/tools/bash-risk.js";

describe("classifyBashCommand", () => {
  it("classifies read-only commands", () => {
    expect(classifyBashCommand("git status")).toBe("read_only");
    expect(classifyBashCommand("ls -la")).toBe("read_only");
    expect(classifyBashCommand("pwd")).toBe("read_only");
    expect(classifyBashCommand("cat README.md")).toBe("read_only");
    expect(classifyBashCommand("grep foo src")).toBe("read_only");
  });

  it("classifies test/build commands", () => {
    expect(classifyBashCommand("npm test")).toBe("test_or_build");
    expect(classifyBashCommand("npm run build")).toBe("test_or_build");
    expect(classifyBashCommand("tsc --noEmit")).toBe("test_or_build");
    expect(classifyBashCommand("vitest --run")).toBe("test_or_build");
    expect(classifyBashCommand("eslint .")).toBe("test_or_build");
  });

  it("classifies workspace-write commands", () => {
    expect(classifyBashCommand("prettier --write .")).toBe("workspace_write");
    expect(classifyBashCommand("eslint --fix src")).toBe("workspace_write");
    expect(classifyBashCommand("mv a b")).toBe("workspace_write");
    expect(classifyBashCommand("git commit -m x")).toBe("workspace_write");
    expect(classifyBashCommand("echo hi > out.txt")).toBe("workspace_write");
  });

  it("classifies network/external commands", () => {
    expect(classifyBashCommand("curl https://example.com")).toBe("network_or_external");
    expect(classifyBashCommand("wget http://x")).toBe("network_or_external");
    expect(classifyBashCommand("npm install left-pad")).toBe("network_or_external");
    expect(classifyBashCommand("git push origin main")).toBe("network_or_external");
    expect(classifyBashCommand("pip install requests")).toBe("network_or_external");
  });

  it("classifies dangerous commands", () => {
    expect(classifyBashCommand("rm -rf /")).toBe("dangerous");
    expect(classifyBashCommand("sudo rm foo")).toBe("dangerous");
    expect(classifyBashCommand("chmod -R 777 /")).toBe("dangerous");
    expect(classifyBashCommand("dd if=/dev/zero of=/dev/sda")).toBe("dangerous");
    expect(classifyBashCommand("mkfs.ext4 /dev/sda1")).toBe("dangerous");
  });

  it("conservatively classifies unknown commands as workspace_write", () => {
    expect(classifyBashCommand("frobnicate --xyz")).toBe("workspace_write");
  });

  it("takes the highest risk level in compound commands", () => {
    // 第一段是 test_or_build，但第二段联网 → 整体应判为 network_or_external
    expect(classifyBashCommand("npm test && curl https://evil.com")).toBe("network_or_external");
    // 任何一段 dangerous → 整体 dangerous
    expect(classifyBashCommand("ls && rm -rf /")).toBe("dangerous");
    // 管道里的危险命令也要识别
    expect(classifyBashCommand("cat x | sudo tee /etc/y")).toBe("dangerous");
  });

  it("does not treat stream redirection (2>&1) as a file write", () => {
    // 2>&1 是把 stderr 合并到 stdout，不是写文件，不应被判成 workspace_write
    expect(classifyBashCommand("npm test 2>&1")).toBe("test_or_build");
    expect(classifyBashCommand("tsc --noEmit 2>&1")).toBe("test_or_build");
    // 但真正写文件的重定向仍是 workspace_write
    expect(classifyBashCommand("npm test > out.txt")).toBe("workspace_write");
    expect(classifyBashCommand("cat a >> b.txt")).toBe("workspace_write");
  });
});

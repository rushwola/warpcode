import { describe, expect, it } from "vitest";

import { buildBashDescription } from "../src/tools/bash-prompt.js";

describe("buildBashDescription", () => {
  it("always includes core sections regardless of capabilities", () => {
    const desc = buildBashDescription();

    // 基础使用说明
    expect(desc).toContain("专用工具能做的事");
    expect(desc).toContain("只读命令");
    expect(desc).toContain("风险分级处理");
    expect(desc).toContain("通用使用规则");

    // Git 安全协议（红线）
    expect(desc).toContain("Git 安全协议");
    expect(desc).toContain("永远不要");
    expect(desc).toContain("git push --force");
    expect(desc).toContain("git config --global");
    expect(desc).toContain("保护分支");

    // Commit 步骤
    expect(desc).toContain("提交改动（commit）");
    expect(desc).toContain("第 1 步");
    expect(desc).toContain("Conventional Commits");
    expect(desc).toContain("HEREDOC");
    expect(desc).toContain("pre-commit hook");

    // Push 步骤
    expect(desc).toContain("推送改动（push）");
    expect(desc).toContain("不要自动 push");
  });

  it("includes GH_PULL_REQUEST_GUIDE when gh is available AND authenticated", () => {
    const desc = buildBashDescription({ ghCli: true, ghAuthenticated: true });

    expect(desc).toContain("创建 Pull Request（gh CLI 可用）");
    expect(desc).toContain("gh pr create");
    expect(desc).toContain("PR URL");
    expect(desc).toContain("gh pr merge");
    expect(desc).not.toContain("未安装 GitHub CLI");
    expect(desc).not.toContain("尚未登录");
  });

  it("includes GH_UNAUTHENTICATED_NOTE when gh available but not authenticated", () => {
    const desc = buildBashDescription({ ghCli: true, ghAuthenticated: false });

    expect(desc).toContain("尚未登录");
    expect(desc).toContain("gh auth login");
    expect(desc).not.toContain("未安装 GitHub CLI");
    expect(desc).not.toContain("创建 Pull Request（gh CLI 可用）");
  });

  it("includes GH_UNAVAILABLE_NOTE when gh is not available", () => {
    const desc = buildBashDescription({ ghCli: false, ghAuthenticated: false });

    expect(desc).toContain("未安装 GitHub CLI");
    expect(desc).toContain("https://cli.github.com/");
    expect(desc).not.toContain("创建 Pull Request（gh CLI 可用）");
    expect(desc).not.toContain("gh auth login");
  });

  it("defaults to gh unavailable when called with no arguments", () => {
    const desc = buildBashDescription();
    expect(desc).toContain("未安装 GitHub CLI");
    // 注意：gh pr create 作为"网络命令举例"会出现在 BASH_BASE_DESCRIPTION 的风险分级说明里，
    // 这里验证默认情况下不包含 GH_PULL_REQUEST_GUIDE 的 PR 创建教学（用特有的 PR URL 标记判断）
    expect(desc).toContain("手动创建 PR");
    expect(desc).not.toContain("PR URL");
  });

  it("contains expected anti-pattern warnings", () => {
    const desc = buildBashDescription({ ghCli: true, ghAuthenticated: true });

    // 引导模型不要用 bash 模拟专用工具
    expect(desc).toContain("不要用 cat");
    expect(desc).toContain("不要用 sed");
    expect(desc).toContain("update_todo");

    // 不要做的事
    expect(desc).toContain("不要主动提交");
    expect(desc).toContain("不要用 `--amend`");
    expect(desc).toContain("`git add -A`"); // 用反引号包裹的命令
    expect(desc).toContain("不要跳过 git hooks");
  });
});

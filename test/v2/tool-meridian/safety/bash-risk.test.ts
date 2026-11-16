/**
 * 【α3 漂移锁测试】v1 test/bash-risk.test.ts 的逐字移植：断言一条不改，仅把 import
 * 指向 v2 搬运副本。任何一侧的分类规则漂移都会让两套测试之一失败，强迫人工对账。
 */
import { describe, expect, it } from "vitest";

import {
  classifyBashCommand,
  isGitDestructiveCommand,
} from "../../../../src/v2/plugins/tool-meridian/safety/bash-risk.js";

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
    // git push 到功能分支属于 network_or_external；推送到保护分支 (main/master) 在 v0.10 升级为 dangerous
    expect(classifyBashCommand("git push origin feature/foo")).toBe("network_or_external");
    expect(classifyBashCommand("git push -u origin my-branch")).toBe("network_or_external");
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

// ─── v0.10 Git Workflow 新增测试 ────────────────────────────────────────

describe("v0.10: git dangerous patterns (hard deny)", () => {
  it("classifies git force push as dangerous", () => {
    expect(classifyBashCommand("git push --force origin main")).toBe("dangerous");
    expect(classifyBashCommand("git push -f origin main")).toBe("dangerous");
    expect(classifyBashCommand("git push --force")).toBe("dangerous");
  });

  it("does NOT classify --force-with-lease as dangerous", () => {
    // --force-with-lease 是更安全的替代，只需要 network force-confirm
    expect(classifyBashCommand("git push --force-with-lease origin feature")).toBe("network_or_external");
  });

  it("classifies git config --global as dangerous", () => {
    expect(classifyBashCommand("git config --global user.name foo")).toBe("dangerous");
    expect(classifyBashCommand("git config --global --list")).toBe("dangerous");
  });

  it("classifies explicit push to protected branches as dangerous", () => {
    expect(classifyBashCommand("git push origin main")).toBe("dangerous");
    expect(classifyBashCommand("git push origin master")).toBe("dangerous");
    expect(classifyBashCommand("git push upstream release")).toBe("dangerous");
    expect(classifyBashCommand("git push origin develop")).toBe("dangerous");
    // refspec 形式：local:main 也应被识别
    expect(classifyBashCommand("git push origin feature-x:main")).toBe("dangerous");
    // 省略 remote 的写法
    expect(classifyBashCommand("git push main")).toBe("dangerous");
    // 夹带 flag
    expect(classifyBashCommand("git push -u origin main")).toBe("dangerous");
    expect(classifyBashCommand("git push --tags origin master")).toBe("dangerous");
  });

  it("does NOT classify plain git push (no args) or push to feature branches as dangerous", () => {
    // 无参数 push（走 tracking 分支）无法静态判定目标，不应硬挡
    expect(classifyBashCommand("git push")).not.toBe("dangerous");
    expect(classifyBashCommand("git push origin feature/foo")).toBe("network_or_external");
    expect(classifyBashCommand("git push upstream my-branch")).toBe("network_or_external");
  });

  it("classifies gh pr merge as dangerous", () => {
    expect(classifyBashCommand("gh pr merge 123")).toBe("dangerous");
    expect(classifyBashCommand("gh pr merge --merge")).toBe("dangerous");
    expect(classifyBashCommand("gh pr merge -r")).toBe("dangerous");
  });
});

describe("v0.10: isGitDestructiveCommand (force-confirm)", () => {
  it("detects git reset --hard", () => {
    expect(isGitDestructiveCommand("git reset --hard HEAD~1")).toBe(true);
    expect(isGitDestructiveCommand("git reset --hard")).toBe(true);
  });

  it("does NOT flag normal git reset (without --hard)", () => {
    expect(isGitDestructiveCommand("git reset HEAD~1")).toBe(false);
    expect(isGitDestructiveCommand("git reset --soft HEAD~1")).toBe(false);
    expect(isGitDestructiveCommand("git reset --mixed HEAD")).toBe(false);
  });

  it("detects git clean -f/-fd/-df", () => {
    expect(isGitDestructiveCommand("git clean -f")).toBe(true);
    expect(isGitDestructiveCommand("git clean -fd")).toBe(true);
    expect(isGitDestructiveCommand("git clean -df")).toBe(true);
    expect(isGitDestructiveCommand("git clean -ffd")).toBe(true);
  });

  it("detects git checkout -- (discard changes)", () => {
    expect(isGitDestructiveCommand("git checkout -- .")).toBe(true);
    expect(isGitDestructiveCommand("git checkout -- src/foo.ts")).toBe(true);
  });

  it("detects git restore", () => {
    expect(isGitDestructiveCommand("git restore .")).toBe(true);
    expect(isGitDestructiveCommand("git restore src/foo.ts")).toBe(true);
    expect(isGitDestructiveCommand("git restore --staged .")).toBe(true);
  });

  it("detects git branch -D (force delete)", () => {
    expect(isGitDestructiveCommand("git branch -D feature-x")).toBe(true);
  });

  it("does NOT flag normal git branch -d (safe delete)", () => {
    expect(isGitDestructiveCommand("git branch -d feature-x")).toBe(false);
  });

  it("works in compound commands", () => {
    expect(isGitDestructiveCommand("echo ok; git reset --hard HEAD~1")).toBe(true);
    expect(isGitDestructiveCommand("git status && git checkout -- .")).toBe(true);
  });
});

describe("v0.10: gh command classification", () => {
  it("classifies gh read-only commands as read_only", () => {
    expect(classifyBashCommand("gh pr list")).toBe("read_only");
    expect(classifyBashCommand("gh pr view 123")).toBe("read_only");
    expect(classifyBashCommand("gh pr status")).toBe("read_only");
    expect(classifyBashCommand("gh pr checks 123")).toBe("read_only");
    expect(classifyBashCommand("gh issue list")).toBe("read_only");
    expect(classifyBashCommand("gh issue view 42")).toBe("read_only");
    expect(classifyBashCommand("gh release list")).toBe("read_only");
    expect(classifyBashCommand("gh release view v1.0")).toBe("read_only");
    expect(classifyBashCommand("gh repo view owner/repo")).toBe("read_only");
    expect(classifyBashCommand("gh auth status")).toBe("read_only");
    expect(classifyBashCommand("gh --version")).toBe("read_only");
    expect(classifyBashCommand("gh help")).toBe("read_only");
  });

  it("classifies gh write operations as network_or_external", () => {
    expect(classifyBashCommand("gh pr create --title x --body y")).toBe("network_or_external");
    expect(classifyBashCommand("gh pr close 123")).toBe("network_or_external");
    expect(classifyBashCommand("gh issue create --title x")).toBe("network_or_external");
    expect(classifyBashCommand("gh release create v1.0")).toBe("network_or_external");
    expect(classifyBashCommand("gh auth login")).toBe("network_or_external");
  });

  it("classifies gh pr merge as dangerous (separately tested above but double-check priority)", () => {
    // gh pr merge 应先被 DANGEROUS_PATTERNS 命中，不会落到 network
    expect(classifyBashCommand("gh pr merge 123")).toBe("dangerous");
  });
});

describe("v0.10: additional git read-only commands", () => {
  it("recognizes more git read-only porcelain commands", () => {
    expect(classifyBashCommand("git tag -l")).toBe("read_only");
    expect(classifyBashCommand("git tag --list")).toBe("read_only");
    expect(classifyBashCommand("git describe --tags")).toBe("read_only");
    expect(classifyBashCommand("git shortlog -sn")).toBe("read_only");
    expect(classifyBashCommand("git blame src/foo.ts")).toBe("read_only");
    expect(classifyBashCommand("git stash list")).toBe("read_only");
    expect(classifyBashCommand("git reflog")).toBe("read_only");
    expect(classifyBashCommand("git branch -a")).toBe("read_only");
    expect(classifyBashCommand("git ls-remote origin")).toBe("network_or_external"); // 有网络
  });

  it("recognizes git plumbing/inspection read-only commands", () => {
    // 用户常用的底层查询命令，纯只读不应弹确认
    expect(classifyBashCommand("git ls-files")).toBe("read_only");
    expect(classifyBashCommand("git ls-tree -r HEAD --name-only")).toBe("read_only");
    expect(classifyBashCommand("git ls-tree HEAD")).toBe("read_only");
    expect(classifyBashCommand("git cat-file -p HEAD")).toBe("read_only");
    expect(classifyBashCommand("git cat-file -t abc123")).toBe("read_only");
    expect(classifyBashCommand("git rev-list --count HEAD")).toBe("read_only");
    expect(classifyBashCommand("git diff-tree --no-commit-id -r HEAD")).toBe("read_only");
    expect(classifyBashCommand("git for-each-ref refs/heads/")).toBe("read_only");
    expect(classifyBashCommand("git symbolic-ref HEAD")).toBe("read_only");
    expect(classifyBashCommand("git name-rev --name-only HEAD")).toBe("read_only");
    expect(classifyBashCommand("git merge-base HEAD main")).toBe("read_only");
    expect(classifyBashCommand("git show-ref --heads")).toBe("read_only");
    expect(classifyBashCommand("git var GIT_AUTHOR_IDENT")).toBe("read_only");
    expect(classifyBashCommand("git fsck")).toBe("read_only");
    expect(classifyBashCommand("git count-objects -v")).toBe("read_only");
    expect(classifyBashCommand("git cherry -v main")).toBe("read_only");
  });
});

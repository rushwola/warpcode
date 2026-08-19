import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile, chmod, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { resolveBinOrNpx } from "../src/lsp/catalog/resolve-bin.js";

describe("resolveBinOrNpx", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  async function makeProject(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "warpcode-bin-"));
    dirs.push(dir);
    return dir;
  }

  it("优先用项目 node_modules/.bin 下的本地可执行文件", async () => {
    const root = await makeProject();
    const binDir = path.join(root, "node_modules", ".bin");
    await mkdir(binDir, { recursive: true });
    const localBin = path.join(binDir, "my-ls");
    await writeFile(localBin, "#!/bin/sh\necho hi\n", "utf8");
    await chmod(localBin, 0o755);

    const result = resolveBinOrNpx({ bin: "my-ls", root, args: ["--stdio"] });
    expect(result.command).toBe(localBin);
    expect(result.args).toEqual(["--stdio"]);
    expect(result.command).not.toBe("npx");
  });

  it("本地/全局都没有时回退到 npx 联网拉取（含 -p 包列表和版本钉死）", async () => {
    const root = await makeProject();
    // 用一个不可能全局存在的 bin 名，确保测试在任何机器上都走 npx 兜底分支。
    const result = resolveBinOrNpx({
      bin: "definitely-not-installed-ls-xyz",
      root,
      args: ["--stdio"],
      npxPackages: ["typescript@^5.7", "typescript-language-server"],
      npxBin: "typescript-language-server",
    });
    expect(result.command).toBe("npx");
    // -p 依次列出两个包（可钉版本），再执行入口 bin，最后透传 server 参数。
    expect(result.args).toEqual([
      "-y",
      "-p", "typescript@^5.7",
      "-p", "typescript-language-server",
      "typescript-language-server",
      "--stdio",
    ]);
  });

  it("包名与 bin 不同时用 npxBin 作为入口", async () => {
    const root = await makeProject();
    const result = resolveBinOrNpx({
      bin: "vscode-eslint-language-server",
      root,
      args: ["--stdio"],
      npxPackages: ["vscode-langservers-extracted"],
    });
    // 这里 npxBin 缺省等于 bin，入口就是 vscode-eslint-language-server。
    expect(result.args).toContain("vscode-eslint-language-server");
    expect(result.args).toContain("vscode-langservers-extracted");
  });
});

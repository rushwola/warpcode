import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { grepTool, setEngineForTests } from "../src/tools/grep.js";
import { StreamEngine } from "../src/tools/grep-engine.js";
import { MAX_FILE_BYTES, MAX_GREP_MATCHES } from "../src/tools/limits.js";
import { ReadTracker } from "../src/tools/read-tracker.js";
import { createWorkspace } from "../src/workspace/workspace.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "warpcode-grep-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

// 本文件是 v1.2.0 大文件流式 hotfix 的行为测试——测试对象是 StreamEngine 路径
// （二进制跳过计数等语义 rg 引擎无法复刻）。强制固定 js-stream 引擎，不依赖
// 机器上是否装了 rg / @vscode/ripgrep。
beforeEach(() => {
  setEngineForTests(new StreamEngine());
});

function makeContext(root: string, signal?: AbortSignal) {
  const workspace = createWorkspace(root);
  return { workspace, readTracker: new ReadTracker(), signal };
}

describe("grep large-file streaming (v1.2.0 hotfix)", () => {
  it("finds a match that lives beyond the MAX_FILE_BYTES prefix (no false negative)", async () => {
    const root = await createTempDir();
    // 构造一个超过读取上限的文件：前面填充噪声行，把唯一匹配串放到 200KB 之后。
    const filler = "x".repeat(200) + "\n";
    const prefix = filler.repeat(Math.ceil(MAX_FILE_BYTES / filler.length) + 50);
    const unique = "THE_UNIQUE_MARKER_deadbeef";
    await writeFile(path.join(root, "big.txt"), prefix + unique + "\n" + filler.repeat(100), "utf8");

    const result = await grepTool.run!({ pattern: "THE_UNIQUE_MARKER_deadbeef" }, makeContext(root));

    expect(result.content).toContain("big.txt:");
    expect(result.content).toContain("THE_UNIQUE_MARKER_deadbeef");
    expect(result.content).not.toContain("No matches found");
    expect(result.metadata).toMatchObject({ filesSkipped: 0 });
  });

  it("skips files that look binary even when large", async () => {
    const root = await createTempDir();
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 50_000, 0x78);
    buffer.write("\0", 10); // 在前缀内放一个 NUL 字节
    buffer.write("FIND_ME", MAX_FILE_BYTES + 10_000);
    await writeFile(path.join(root, "bin.dat"), buffer);

    const result = await grepTool.run!({ pattern: "FIND_ME" }, makeContext(root));

    expect(result.content).toContain("No matches found");
    expect(result.metadata).toMatchObject({ filesSkipped: 1 });
  });

  it("stops streaming once MAX_GREP_MATCHES is reached", async () => {
    const root = await createTempDir();
    // 构造一个大文件，包含远超上限的匹配行。
    const line = "MATCH_LINE value\n";
    const content = line.repeat(MAX_GREP_MATCHES + 500);
    // 确保文件确实超过读取上限，进入流式分支。
    const big = content + "z".repeat(MAX_FILE_BYTES);
    await writeFile(path.join(root, "many.txt"), big, "utf8");

    const result = await grepTool.run!({ pattern: "MATCH_LINE" }, makeContext(root));

    expect(result.metadata).toMatchObject({ truncated: true, matchCount: MAX_GREP_MATCHES });
    const dataLines = result.content.split("\n").filter((l) => l.startsWith("many.txt:"));
    expect(dataLines).toHaveLength(MAX_GREP_MATCHES);
  });

  it("honors an abort signal while scanning a large file", async () => {
    const root = await createTempDir();
    const line = "needle in a haystack\n";
    // 大文件，匹配项很靠前，文件本身很大。
    await writeFile(
      path.join(root, "abort.txt"),
      "TARGET_HERE\n" + line.repeat(200_000),
      "utf8",
    );

    const controller = new AbortController();
    const context = makeContext(root, controller.signal);
    controller.abort();

    // abort 发生在流开始前/开始时；不应抛出，且只返回有限结果。
    const result = await grepTool.run!({ pattern: "TARGET_HERE|needle" }, context);
    expect(typeof result.content).toBe("string");
  });

  it("clips an oversized single-line match around the hit (marker stays visible)", async () => {
    const root = await createTempDir();
    // 300KB 单行：标记放在 250KB 处（等价用户测试场景）。结果里必须能看到标记本身，
    // 且整行不能被完整塞进输出（行截断生效）。
    await writeFile(
      path.join(root, "one-line.txt"),
      "x".repeat(250_000) + "SINGLE_LINE_MARKER" + "x".repeat(50_000),
      "utf8",
    );

    const result = await grepTool.run!({ pattern: "SINGLE_LINE_MARKER" }, makeContext(root));

    expect(result.content).toContain("one-line.txt:");
    expect(result.content).toContain("SINGLE_LINE_MARKER");
    // 截断后总长应远小于原始 300KB（240 字符窗口 + 路径前缀 + 省略号）。
    expect(result.content.length).toBeLessThan(1_000);
    expect(result.content).toMatch(/…$/u); // 尾部省略号表明行被截断
    expect(result.metadata).toMatchObject({ filesSkipped: 0 });
  });

  it("reports no match when a large file genuinely does not contain the pattern", async () => {
    const root = await createTempDir();
    const content = "a".repeat(MAX_FILE_BYTES + 100_000);
    await writeFile(path.join(root, "nomatch.txt"), content, "utf8");

    const result = await grepTool.run!({ pattern: "DOES_NOT_EXIXYZ" }, makeContext(root));

    expect(result.content).toContain("No matches found");
    expect(result.metadata).toMatchObject({ filesScanned: 1, filesSkipped: 0 });
  });
});

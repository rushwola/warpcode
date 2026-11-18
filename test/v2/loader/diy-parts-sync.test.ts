/**
 * examples/diy 规范源与 test 夹具的字节相等守卫。
 *
 * 测试为了 hermetic 用字符串夹具（不依赖 cwd/仓库布局），examples/diy 是
 * 人读且可复制进工作区的规范源——两份内容必须逐字节一致，否则 dogfood 手册
 * 教的部件与测试覆盖的部件不是同一个东西。本测试是唯一允许 fs 读 examples 的地方。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { diyContextTrimFiles, diySubagentFiles } from "../support/diy-parts.js";

const here = dirname(fileURLToPath(import.meta.url));
const examplesRoot = join(here, "..", "..", "..", "examples", "diy");

describe("M-1 DIY 部件：examples 规范源与测试夹具字节一致", () => {
  const cases: Array<[string, Record<string, string>]> = [
    ["context-trim", diyContextTrimFiles()],
    ["subagent-recursion", diySubagentFiles()],
  ];
  for (const [dir, fixture] of cases) {
    it(`${dir} 的每个文件与夹具字符串逐字节相等`, () => {
      for (const [rel, expected] of Object.entries(fixture)) {
        const onDisk = readFileSync(join(examplesRoot, dir, rel), "utf8");
        expect(onDisk).toBe(expected);
      }
    });
  }
});

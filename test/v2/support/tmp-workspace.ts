/**
 * 临时工作区测试辅助（α2 首次引入 FS fixture）。
 *
 * v2/kernel 的既有测试都是纯内存的；loader/core-zang 需要真实目录结构
 * （.warpcode/plugins、warpcode.jsonc、auth.json、构建缓存），统一从这里
 * 拿一个 mkdtemp 出来的隔离目录，afterEach 调 cleanup 整树删除。
 * 范式对齐 v1 test/config-auth.test.ts 的 mkdtempSync + rmSync。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TmpWorkspace {
  /** 临时工作区根目录绝对路径。 */
  readonly dir: string;
  /** 拼出根目录下的绝对路径（不创建）。 */
  path(...parts: string[]): string;
  /** 递归创建相对目录，返回该目录绝对路径。 */
  mkdir(rel: string): string;
  /** 写文本文件（自动建父目录），返回文件绝对路径。 */
  write(rel: string, content: string): string;
  /** 读文本文件。 */
  read(rel: string): string;
  /** 在 .warpcode/plugins/<name>/ 下铺一个插件 fixture，files 是相对插件根的路径→内容。 */
  writePlugin(name: string, files: Record<string, string>): string;
  /** 整树删除（force + recursive，重复调用安全）。 */
  cleanup(): void;
}

export function makeTmpWorkspace(prefix = "warpcode-v2-"): TmpWorkspace {
  const dir = mkdtempSync(join(tmpdir(), prefix));

  const abs = (rel: string): string => join(dir, rel);

  return {
    dir,
    path: (...parts) => join(dir, ...parts),
    mkdir(rel) {
      const full = abs(rel);
      mkdirSync(full, { recursive: true });
      return full;
    },
    write(rel, content) {
      const full = abs(rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content);
      return full;
    },
    read(rel) {
      return readFileSync(abs(rel), "utf8");
    },
    writePlugin(name, files) {
      const pluginDir = join(".warpcode", "plugins", name);
      for (const [relPath, content] of Object.entries(files)) {
        this.write(join(pluginDir, relPath), content);
      }
      return this.path(pluginDir);
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

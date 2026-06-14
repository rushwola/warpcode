import { lstat, open, readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { MAX_FILE_BYTES } from "../tools/limits.js";
import { LoopForgeError } from "../utils/errors.js";
import { isIgnoredDirectoryName } from "./ignore.js";
import { resolveSafePath } from "./path-safety.js";
import type { Workspace, WorkspaceDirEntry, WorkspaceFileEntry, WorkspacePathStat } from "./types.js";

/**
 * 创建一个绑定到指定 root 的 Workspace。
 *
 * v0.2 默认会传入 `process.cwd()`。把 root 显式传进来，而不是在工具内部读取
 * process.cwd()，可以让测试、subagent、worktree 等未来场景更容易隔离。
 */
export function createWorkspace(root: string = process.cwd()): Workspace {
  const workspaceRoot = path.resolve(root);

  return {
    root: workspaceRoot,

    resolvePath(inputPath: string): string {
      return resolveSafePath(workspaceRoot, inputPath);
    },

    async stat(inputPath: string): Promise<WorkspacePathStat> {
      const targetPath = resolveSafePath(workspaceRoot, inputPath);
      const fileStat = await lstat(targetPath);

      return {
        type: fileStat.isDirectory() ? "directory" : "file",
        sizeBytes: fileStat.size,
      };
    },

    async readFile(inputPath: string): Promise<string> {
      /**
       * 所有文件读取必须先经过 resolvePath。这样 path traversal、workspace 外绝对路径
       * 等安全检查集中在 workspace 层，而不是散落在各个工具里。
       */
      const filePath = resolveSafePath(workspaceRoot, inputPath);
      return readFile(filePath, "utf8");
    },

    async readFileWithMeta(inputPath: string) {
      const filePath = resolveSafePath(workspaceRoot, inputPath);
      const fileStat = await lstat(filePath);

      if (fileStat.isDirectory()) {
        throw new LoopForgeError(`Path is a directory: ${toWorkspacePath(workspaceRoot, filePath)}`);
      }

      /**
       * 大文件只读取前 MAX_FILE_BYTES 个字节，避免先把整个文件载入内存再截断。
       * Buffer 可能在多字节 UTF-8 字符中间截断；toString 会用 replacement character
       * 表示不完整字符。v0.3 接受这个简化，后续可按行/字符边界做更精细处理。
       */
      const buffer = fileStat.size > MAX_FILE_BYTES
        ? await readFirstBytes(filePath, MAX_FILE_BYTES)
        : await readFile(filePath);

      return {
        content: buffer.toString("utf8"),
        sizeBytes: fileStat.size,
        truncated: fileStat.size > MAX_FILE_BYTES,
      };
    },

    async listFiles(inputPath: string = "."): Promise<WorkspaceDirEntry[]> {
      const directoryPath = resolveSafePath(workspaceRoot, inputPath);
      const directoryEntries = await readdir(directoryPath, { withFileTypes: true });

      return directoryEntries
        .filter((entry) => {
          if (entry.isDirectory()) {
            return !isIgnoredDirectoryName(entry.name);
          }

          return entry.isFile();
        })
        .map((entry) => ({
          name: entry.name,
          path: toWorkspacePath(workspaceRoot, path.join(directoryPath, entry.name)),
          type: entry.isDirectory() ? "directory" as const : "file" as const,
        }));
    },

    /**
     * 递归遍历 workspace 内的普通文件。
     *
     * 这个方法是 glob / grep 等搜索工具的底层文件来源：它只负责在安全边界内、跳过默认
     * 忽略目录、按需产出文件路径；具体的路径模式匹配和文本搜索仍然留在工具层实现。
     */
    async *walkFiles(inputPath: string = "."): AsyncIterable<WorkspaceFileEntry> {
      /**
       * 递归遍历入口也必须先做 path safety 检查。
       *
       * glob / grep 会把模型给出的搜索范围传到这里；即使它们只是只读搜索工具，也不能允许
       * `../` 或 workspace 外绝对路径把遍历范围扩展到项目目录之外。
       */
      const startPath = resolveSafePath(workspaceRoot, inputPath);

      /**
       * 具体递归逻辑放在独立 generator 中，createWorkspace 只负责绑定 workspaceRoot。
       * yield* 可以把内部 generator 产生的每个文件项原样转发给调用方，同时保持懒遍历：
       * glob / grep 达到结果上限后停止消费时，后续目录就不会继续扫描。
       */
      yield* walkWorkspaceFiles(workspaceRoot, startPath);
    },
  };
}

async function readFirstBytes(filePath: string, byteCount: number): Promise<Buffer> {
  const fileHandle = await open(filePath, "r");

  try {
    const buffer = Buffer.alloc(byteCount);
    const result = await fileHandle.read(buffer, 0, byteCount, 0);
    return buffer.subarray(0, result.bytesRead);
  } finally {
    await fileHandle.close();
  }
}

async function* walkWorkspaceFiles(
  workspaceRoot: string,
  startPath: string,
): AsyncIterable<WorkspaceFileEntry> {
  const startStat = await lstat(startPath);

  if (startStat.isFile()) {
    yield {
      path: toWorkspacePath(workspaceRoot, startPath),
      absolutePath: startPath,
    };
    return;
  }

  if (!startStat.isDirectory()) {
    return;
  }

  const entries = await readdir(startPath, { withFileTypes: true });

  for (const entry of entries) {
    const absolutePath = path.join(startPath, entry.name);

    if (entry.isDirectory()) {
      if (isIgnoredDirectoryName(entry.name)) {
        continue;
      }

      yield* walkWorkspaceFiles(workspaceRoot, absolutePath);
      continue;
    }

    if (entry.isFile()) {
      yield {
        path: toWorkspacePath(workspaceRoot, absolutePath),
        absolutePath,
      };
    }
  }
}

function toWorkspacePath(workspaceRoot: string, absolutePath: string): string {
  const relativePath = path.relative(workspaceRoot, absolutePath);
  return relativePath === "" ? "." : relativePath.split(path.sep).join("/");
}

import { lstat, open, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { MAX_FILE_BYTES } from "../tools/limits.js";
import { WarpcodeError } from "../utils/errors.js";
import { isIgnoredDirectoryName } from "./ignore.js";
import { resolveSafePath, resolveSafeReferencePath } from "./path-safety.js";
import type { Workspace, WorkspaceDirEntry, WorkspaceFileEntry, WorkspacePathStat } from "./types.js";

/**
 * v0.x 阶段文件工具统一按 UTF-8 文本处理。
 *
 * 当前不做二进制写入、编码探测或多编码支持；后续如果要支持这些能力，应先扩展
 * Workspace 的读写接口，而不是让各个工具散落不同编码字面量。
 */
const TEXT_FILE_ENCODING = "utf8";

/**
 * 创建一个绑定到指定 root 的 Workspace。
 *
 * v0.2 默认会传入 `process.cwd()`。把 root 显式传进来，而不是在工具内部读取
 * process.cwd()，可以让测试、subagent、worktree 等未来场景更容易隔离。
 */
export function createWorkspace(root: string = process.cwd()): Workspace {
  const workspaceRoot = path.resolve(root);

  // v1.2.2：reference 根闭包。默认空 Map；ReferenceNavigationService.attach() 注入。
  let referenceRoots: ReadonlyMap<string, string> = new Map();

  return {
    root: workspaceRoot,

    resolvePath(inputPath: string): string {
      // v1.2.2：@-前缀分流到 reference 根。
      if (inputPath.startsWith("@")) {
        return resolveSafeReferencePath(referenceRoots, inputPath).absolute;
      }
      return resolveSafePath(workspaceRoot, inputPath);
    },

    /** v1.2.2：注入 reference 根（ReferenceNavigationService.attach() 调用）。 */
    setReferenceRoots(roots: ReadonlyMap<string, string>): void {
      referenceRoots = roots;
    },

    /** v1.2.2：列出当前已挂载的 reference 根（供 list_files/glob/grep 的 scope="all" 枚举）。 */
    getReferenceRoots(): ReadonlyMap<string, string> {
      return referenceRoots;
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
      return readFile(filePath, TEXT_FILE_ENCODING);
    },

    async readFileWithMeta(inputPath: string) {
      /**
       * v1.2.2：@-前缀路径走 reference 解析（与 resolvePath 同形态）。
       *
       * 不走 resolveSafePath（workspace 边界）的原因：reference 目录在 workspace root
       * 外，必须由 resolveSafeReferencePath 接管并校验 reference allowlist。
       * 工具拿到 find_file 跨根搜出的 "@sdk/src/auth.ts" 后，read_file 应当能直接读。
       */
      const filePath = inputPath.startsWith("@")
        ? resolveSafeReferencePath(referenceRoots, inputPath).absolute
        : resolveSafePath(workspaceRoot, inputPath);
      const fileStat = await lstat(filePath);

      if (fileStat.isDirectory()) {
        /**
         * 错误消息形态分两种：workspace 路径用相对 workspace 路径（向后兼容既有错误文案），
         * reference 路径用原始 @ 路径（用户能直接复制粘贴重试）。
         */
        const displayPath = inputPath.startsWith("@") ? inputPath : toWorkspacePath(workspaceRoot, filePath);
        throw new WarpcodeError(`Path is a directory: ${displayPath}`);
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
        content: buffer.toString(TEXT_FILE_ENCODING),
        sizeBytes: fileStat.size,
        truncated: fileStat.size > MAX_FILE_BYTES,
      };
    },

    /**
     * 向 workspace 内安全写入文本文件。
     *
     * Workspace 层只负责最底层的文件系统边界：路径必须在 workspace root 内、目标不能是目录、
     * 写入使用固定 UTF-8 编码。至于 diff preview、用户确认、read-before-write 和 staleness
     * check，都属于 edit_file / write_file 工具层职责，不放在这里。
     */
    async writeFile(inputPath: string, content: string) {
      /**
       * 写入工具传进来的 path 仍然来自模型 tool input，不能信任。
       *
       * 即使 edit_file / write_file 工具层已经做过校验，Workspace 作为文件系统边界也必须
       * 再执行一次 resolveSafePath，确保 `../` 或 workspace 外绝对路径无法逃逸项目目录。
       */
      const filePath = resolveSafePath(workspaceRoot, inputPath);

      /**
       * lstat 有两个用途：
       *
       * 1. 如果路径已存在，检查它是不是目录，避免把目录当文件覆盖。
       * 2. 如果路径不存在，把 ENOENT 视为“允许创建新文件”的正常情况。
       *
       * 其他错误，例如权限问题，需要继续抛出，让 ToolExecutor 转成 error tool_result。
       */
      const fileStat = await lstat(filePath).catch((error: unknown) => {
        if (isNotFoundError(error)) {
          return undefined;
        }

        throw error;
      });

      if (fileStat?.isDirectory()) {
        throw new WarpcodeError(`Path is a directory: ${toWorkspacePath(workspaceRoot, filePath)}`);
      }

      /**
       * v0.4 不自动创建父目录。这样 write_file 的副作用范围更可预测，也避免模型通过
       * 一次工具调用悄悄创建复杂目录树。
       */
      await writeFile(filePath, content, TEXT_FILE_ENCODING);

      /**
       * 写入后重新 stat，而不是用 Buffer.byteLength(content) 直接返回。
       *
       * 这样返回的 sizeBytes 来自真实落盘文件，后续如果写入策略变成临时文件、rename、
       * 或平台行为有差异，这里仍然以文件系统事实为准。
       */
      const writtenStat = await lstat(filePath);

      return {
        path: toWorkspacePath(workspaceRoot, filePath),
        sizeBytes: writtenStat.size,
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

function isNotFoundError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "ENOENT";
}

import { readFile } from "node:fs/promises";
import path from "node:path";

import { resolveSafePath } from "./path-safety.js";
import type { Workspace } from "./types.js";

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

    async readFile(inputPath: string): Promise<string> {
      /**
       * 所有文件读取必须先经过 resolvePath。这样 path traversal、workspace 外绝对路径
       * 等安全检查集中在 workspace 层，而不是散落在各个工具里。
       */
      const filePath = resolveSafePath(workspaceRoot, inputPath);
      return readFile(filePath, "utf8");
    },
  };
}

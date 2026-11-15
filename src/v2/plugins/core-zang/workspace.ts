/**
 * workspace 脏腑：v1 createWorkspace 的窄包装。
 *
 * 只暴露 α2 段体/脏腑内部需要的 root、路径安全与文本读写；工具化（read_file 等）
 * 是 α3 的事。路径越界由 v1 path-safety 抛 WorkspacePathError，这里原样透出，
 * 不在 v2 重写安全边界（红线：安全模块只搬运不重写）。
 */
import { createWorkspace } from "../../../workspace/workspace.js";
import type { ServiceFactory } from "../../kernel/index.js";

export interface WorkspaceZang {
  /** 工作区绝对根目录。 */
  readonly root: string;
  /** 把 workspace 相对路径解析为安全绝对路径；越界抛 WorkspacePathError。 */
  resolveSafePath(rel: string): string;
  /** 读 UTF-8 文本（经 v1 大文件截断策略）。 */
  readText(rel: string): Promise<string>;
  /** 写 UTF-8 文本（v1 不自动建父目录、拒绝覆盖目录）。 */
  writeText(rel: string, content: string): Promise<void>;
}

export interface WorkspaceZangOptions {
  root: string;
}

export function createWorkspaceZang(options: WorkspaceZangOptions): ServiceFactory<WorkspaceZang> {
  const workspace = createWorkspace(options.root);

  return () => ({
    root: workspace.root,
    resolveSafePath(rel: string): string {
      return workspace.resolvePath(rel);
    },
    async readText(rel: string): Promise<string> {
      return workspace.readFile(rel);
    },
    async writeText(rel: string, content: string): Promise<void> {
      await workspace.writeFile(rel, content);
    },
  });
}

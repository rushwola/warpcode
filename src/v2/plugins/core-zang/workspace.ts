/**
 * workspace 脏腑：v1 createWorkspace 的窄包装。
 *
 * 只暴露 α2 段体/脏腑内部需要的 root、路径安全与文本读写；工具化（read_file 等）
 * 是 α3 的事。路径越界由 v1 path-safety 抛 WorkspacePathError，这里原样透出，
 * 不在 v2 重写安全边界（红线：安全模块只搬运不重写）。
 */
import { createWorkspace } from "../../../workspace/workspace.js";
import type { ServiceFactory } from "../../kernel/index.js";

/**
 * 带元信息的文件读取结果（α3 read_file 参考工具需要）。
 *
 * 形状逐字对齐 v1 Workspace.readFileWithMeta 的返回：200KB 截断边界（v1 MAX_FILE_BYTES）
 * 烤在 v1 workspace 层，本脏腑不持有该常量，也不重复实现——截断策略调整只改 v1 一处，
 * v2 工具经 metadata 把 truncated/sizeBytes 投影进 tool_result。
 */
export interface WorkspaceReadMeta {
  /** UTF-8 文本正文；大文件时只是前 MAX_FILE_BYTES 字节的解码结果。 */
  content: string;
  /** 文件真实字节数（来自 lstat，不是 content 的长度）。 */
  sizeBytes: number;
  /** 是否触发了大文件前缀截断。 */
  truncated: boolean;
}

export interface WorkspaceZang {
  /** 工作区绝对根目录。 */
  readonly root: string;
  /** 把 workspace 相对路径解析为安全绝对路径；越界抛 WorkspacePathError。 */
  resolveSafePath(rel: string): string;
  /** 读 UTF-8 文本（不截断的 v1 readFile 通道，供段体/脏腑内部使用）。 */
  readText(rel: string): Promise<string>;
  /**
   * 读 UTF-8 文本并附大小/截断元信息（α3 read_file 工具通道）。
   * 目录路径由 v1 抛 WarpcodeError("Path is a directory: ...")，越界抛 WorkspacePathError，
   * 均原样透出，由工具脉 guardedExecute 段归一化为 error outcome。
   */
  readTextWithMeta(rel: string): Promise<WorkspaceReadMeta>;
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
    async readTextWithMeta(rel: string): Promise<WorkspaceReadMeta> {
      // 纯转发：截断边界、目录拒绝、@reference 分流全部留在 v1 workspace 实现里，
      // 脏腑层不重新发明任何文件系统规则。
      return workspace.readFileWithMeta(rel);
    },
    async writeText(rel: string, content: string): Promise<void> {
      await workspace.writeFile(rel, content);
    },
  });
}

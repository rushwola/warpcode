/**
 * Workspace 表示 LoopForge 当前允许访问的本地工作区。
 *
 * v0.2 中，所有文件工具都必须通过 Workspace 访问文件系统。这样可以把路径解析和
 * workspace 边界检查集中在一层，而不是让每个工具直接调用 fs。
 */
export type Workspace = {
  /** 当前工作区根目录，所有文件访问都必须限制在这个目录内部。 */
  root: string;

  /**
   * 将模型或用户提供的路径解析为安全的绝对路径。
   *
   * 如果解析后的路径逃逸到 workspace root 外部，应抛出错误。
   */
  resolvePath(inputPath: string): string;

  /**
   * 读取 workspace 内的文本文件。
   *
   * 实现必须先通过 resolvePath 做路径安全检查，再访问文件系统。
   */
  readFile(inputPath: string): Promise<string>;
};

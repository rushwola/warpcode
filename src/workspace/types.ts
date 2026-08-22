/**
 * Workspace 表示 Warpcode 当前允许访问的本地工作区。
 *
 * 所有文件工具都必须通过 Workspace 访问文件系统。这样可以把路径解析、workspace
 * 边界检查、递归遍历忽略规则和读取大小限制集中在一层，而不是让每个工具直接调用 fs。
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
   * 查询 workspace 内路径的基础文件系统信息。
   *
   * 工具层用它在读取前区分文件和目录，避免把目录读取错误暴露为底层 fs 异常。
   */
  stat(inputPath: string): Promise<WorkspacePathStat>;

  /**
   * 读取 workspace 内的文本文件。
   *
   * 这个方法保持 v0.2 的简单签名，方便已有调用点继续使用。需要知道文件大小和截断状态的
   * 工具应使用 readFileWithMeta。
   */
  readFile(inputPath: string): Promise<string>;

  /**
   * 在大小边界内读取 workspace 内的文本文件，并返回读取元信息。
   *
   * 如果文件超过当前阶段的最大读取字节数，内容会被截断，调用方可以通过 truncated
   * 告知模型该结果不是完整文件。
   */
  readFileWithMeta(inputPath: string): Promise<WorkspaceFileRead>;

  /**
   * 向 workspace 内安全写入文本文件。
   *
   * Workspace 只负责路径边界和底层 I/O，不负责用户确认、diff 生成或 read-before-write。
   */
  writeFile(inputPath: string, content: string): Promise<WorkspaceFileWrite>;

  /** 列出目录的直接子项，不递归。 */
  listFiles(inputPath?: string): Promise<WorkspaceDirEntry[]>;

  /**
   * 递归遍历文件。
   *
   * 遍历时会跳过 workspace 默认忽略目录，只 yield 普通文件，不跟随符号链接。
   */
  walkFiles(inputPath?: string): AsyncIterable<WorkspaceFileEntry>;

  /**
   * v1.2.2 reference 注入：name → 已挂载 reference absDir。
   *
   * ReferenceNavigationService.attach() 调用：把当前已物化的 reference 根目录注入
   * workspace，使 `workspace.resolvePath("@<ref>/<path>")` 能正确路由到 reference absDir。
   * detach() 时设回空 Map。
   *
   * 设置后 `workspace.resolvePath` 内部判 `@` 前缀分流：
   * - `@<ref>/<path>` → resolveSafeReferencePath(refs, inputPath) → 返回 absPath
   * - 其他 → resolveSafePath(workspaceRoot, inputPath)（原行为不变）
   *
   * 这是可选方法——既有 Workspace 实现的测试 mock 不需要它；ReferenceNavigationService
   * 通过类型守卫 `(workspace as Workspace & { setReferenceRoots?: ... }).setReferenceRoots?.(map)`
   * 调用，避免破坏未实现该方法的 workspace 测试。
   */
  setReferenceRoots?(roots: ReadonlyMap<string, string>): void;

  /**
   * v1.2.2 跨根工具（list_files / glob / grep 的 scope="all"）需要枚举已挂载的
   * reference 根。返回 `name → absDir` Map（与 setReferenceRoots 接受的形状一致）。
   *
   * 未挂载任何 reference 时返回空 Map——scope="all" 此时退化为 workspace-only 行为。
   *
   * 与 setReferenceRoots 一样：可选方法——保持与未实现注入的 workspace mock 兼容；
   * 工具通过 `workspace.getReferenceRoots?.() ?? new Map()` 的形式安全读取。
   */
  getReferenceRoots?(): ReadonlyMap<string, string>;
};

export type WorkspacePathStat = {
  type: "file" | "directory";
  sizeBytes: number;
};

export type WorkspaceFileRead = {
  content: string;
  sizeBytes: number;
  truncated: boolean;
};

export type WorkspaceFileWrite = {
  /** 相对 workspace root 的路径，使用 / 作为分隔符。 */
  path: string;
  sizeBytes: number;
};

export type WorkspaceDirEntry = {
  name: string;
  /** 相对 workspace root 的路径，使用 / 作为分隔符，便于模型和 glob 工具理解。 */
  path: string;
  type: "file" | "directory";
};

export type WorkspaceFileEntry = {
  /** 相对 workspace root 的路径，使用 / 作为分隔符。 */
  path: string;
  absolutePath: string;
};

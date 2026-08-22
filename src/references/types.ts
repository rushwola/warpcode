/**
 * v1.2.2 跨项目 reference 内核类型。
 *
 * 设计要点：
 * - AttachedReference 与 ReferenceState 是同一对象的两种视图——AttachedReference 是内核
 *   持有形态（含 absDir），ReferenceState 是给 UI / runtime 暴露的脱敏视图（不暴露 absDir
 *   之外的安全敏感信息如 origin URL）。
 * - status 用判别联合：成功/加载中用字符串；错误/落后 N commits 用 object——这样序列化为
 *   postMessage 时不会丢失结构信息。
 *
 * 不导出 PR-2 阶段不需要的字段（如 fetch 进度百分比等，留给未来）。
 */
import type { ReferenceConfig, ResolvedReference } from "../config/types.js";

/** 已挂载的 reference 状态（union 内为 error/落后 N commits 时 object 形态）。 */
export type ReferenceStatus =
  | "ready"
  | "loading"
  | { kind: "error"; message: string }
  | { kind: "behind"; commits: number };

/** 已挂载 reference 的内核视图（含 absDir 等运行时信息，UI 不直接消费）。 */
export type AttachedReference = {
  /** 用户声明的名字（@-语法里的标识）。 */
  name: string;
  /** local / git（保留用户原始形态）。 */
  type: "local" | "git";
  /** 解析后的绝对路径：local 即原 path 绝对化；git 是物化后的 cachePath。 */
  absDir: string;
  /** 用户声明的描述；null = 未声明（不注入 prompt 段）。 */
  description: string | null;
  /** 物化 / 刷新状态。 */
  status: ReferenceStatus;
  /** 用户原始 URL（git 才有）；用于 git fetch / reset 时回填。 */
  origin?: { url: string; branch: string };
  /** 隐藏标记（schema 接受字段，本期不参与过滤；保留以便未来过滤）。 */
  hidden: boolean;
};

/** UI / runtime 消费的 reference 状态视图（不暴露 absDir 安全敏感路径）。 */
export type ReferenceState = {
  name: string;
  type: "local" | "git";
  /** 对用户可读的路径描述（local 为原 path；git 为 cachePath 相对 ~/.warpcode/repos 的部分）。 */
  displayPath: string;
  description: string | null;
  status: ReferenceStatus;
  hidden: boolean;
  /** git 才会有 origin 信息。 */
  origin?: { url: string; branch: string };
};

/** ReferenceService 抛出的物化错误（含 reference name + 触发命令）。 */
export class ReferenceMaterializeError extends Error {
  constructor(
    public readonly referenceName: string,
    public readonly command: string,
    public readonly exitCode: number | null,
    public readonly stderr: string,
    cause?: unknown,
  ) {
    super(
      `reference "${referenceName}" materialize failed (${command}): exit=${exitCode ?? "n/a"} stderr=${stderr.slice(0, 200)}`,
    );
    this.name = "ReferenceMaterializeError";
    if (cause !== undefined) this.cause = cause;
  }
}

/** git reference 的解析结果（host / path / branch 三段）。 */
export type ParsedGitOrigin = {
  host: string;
  path: string;
  branch: string;
};

/**
 * 用户在设置页 add reference 时提交的输入（runtime API 用）。
 *
 * 与 ReferenceConfig 略有差异：name/path/url 强制非空（避免 UI 提交半成品），
 * branch 可选（git reference 缺省 "main"）。
 */
export type ReferenceConfigInput =
  | { name: string; type: "local"; path: string; description?: string; hidden?: boolean }
  | { name: string; type: "git"; url: string; branch?: string; description?: string; hidden?: boolean };

/**
 * 把 ResolvedReference 转换为 AttachedReference 的初始形态（status=loading）。
 *
 * 不做实际物化；物化由 ReferenceService.start() / refreshReference() 触发。
 * local reference 直接把 path 转绝对路径；git reference 用 cachePathFor 计算。
 */
export function initAttachedFromResolved(
  ref: ResolvedReference,
  cwd: string,
  cachePathFor: (origin: { host: string; path: string; branch: string }) => string,
  parseGitOrigin: (url: string, branch: string) => ParsedGitOrigin | { error: string },
): AttachedReference {
  if (ref.type === "local") {
    return {
      name: ref.name,
      type: "local",
      absDir: pathResolve(cwd, ref.path),
      description: ref.description,
      status: "loading",
      hidden: ref.hidden,
    };
  }
  const parsed = parseGitOrigin(ref.url, ref.branch);
  if ("error" in parsed) {
    return {
      name: ref.name,
      type: "git",
      absDir: "",
      description: ref.description,
      status: { kind: "error", message: `invalid url: ${parsed.error}` },
      origin: { url: ref.url, branch: ref.branch },
      hidden: ref.hidden,
    };
  }
  return {
    name: ref.name,
    type: "git",
    absDir: cachePathFor(parsed),
    description: ref.description,
    status: "loading",
    origin: { url: ref.url, branch: ref.branch },
    hidden: ref.hidden,
  };
}

/** resolve 相对路径到绝对路径（绝对路径保持不变）；test 用 stub 可替换。 */
function pathResolve(cwd: string, p: string): string {
  // 用 dynamic require 避免在 kernel 顶层硬绑 node:path（test 时 vitest 可 stub）
  // 实际生产路径走 path.resolve；测试通过 vi.mock 替换。
  const path = require("node:path") as typeof import("node:path");
  return path.resolve(cwd, p);
}

/** 解析 ResolvedReference 为 kernel 形态（兼容 ReferenceConfig 也接收为输入）。 */
export type AnyReferenceConfig = ReferenceConfig | ResolvedReference | ReferenceConfigInput;
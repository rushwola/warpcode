/**
 * 路径收集器：把工作区的文件（以及用于导航的父目录）变成一个有序路径列表喂给 FileIndex。
 *
 * 两阶段 git 构建（快、且尊重 .gitignore）：
 *   1. `git ls-files --recurse-submodules` 读取已跟踪文件（直接读 .git/index 二进制，毫秒级）。
 *   2. `git ls-files --others --exclude-standard` 补上未跟踪但未被忽略的文件（新建文件）。
 * 任一阶段失败（非 git 仓库、git 不存在、超时）都降级到 workspace.walkFiles() 兜底遍历。
 *
 * 目录条目：除了文件，还把每个文件的父目录（如 src/、src/auth/）加入列表，让 find_file 能
 * 直接跳转到目录。目录以 "/" 结尾，与文件区分。
 */
import { isInsideGitWorkTree, runGit } from "./git-runner.js";
import { sampleSignature } from "./file-index/signature.js";
import type { IndexedPath } from "./file-index/types.js";
import type { Workspace } from "../workspace/types.js";

/** 单次 git 命令的超时（毫秒）。tracked 文件列表可能很大，但仍应在秒级返回。 */
const GIT_TIMEOUT_MS = 5000;

export type ScanResult = {
  /** 去重、排序后的全部条目（文件 + 目录）。 */
  entries: IndexedPath[];
  /** 基于条目列表的采样签名，用于判断是否需要重建。 */
  signature: number;
  /** 本次是否走了 git 路径（false = workspace 兜底，便于日志/调试）。 */
  usedGit: boolean;
};

/**
 * 扫描工作区，返回可直接喂给 FileIndex 的条目列表。
 *
 * @param signal 中断信号（turn 取消 / dispose 时触发），中断后尽力返回已收集内容。
 */
export async function scanWorkspace(workspace: Workspace, signal?: AbortSignal): Promise<ScanResult> {
  const useGit = await isInsideGitWorkTree(workspace.root, signal).catch(() => false);

  let files: string[];
  if (useGit) {
    files = await listGitFiles(workspace.root, signal);
  } else {
    files = await listViaWorkspace(workspace, signal);
  }

  const entries = withParentDirectories(files);
  return {
    entries,
    signature: sampleSignature(entries.map((e) => e.path)),
    usedGit: useGit,
  };
}

/** 两阶段 git 收集；任一阶段失败则降级到 workspace 遍历。 */
async function listGitFiles(cwd: string, signal?: AbortSignal): Promise<string[]> {
  const tracked = await runGit(
    ["ls-files", "--recurse-submodules"],
    { cwd, timeoutMs: GIT_TIMEOUT_MS, signal },
  );
  if (!tracked.ok) {
    // tracked 阶段失败说明 git 不可用/仓库异常，直接返回空，由调用方兜底。
    return [];
  }

  const untracked = await runGit(
    ["ls-files", "--others", "--exclude-standard"],
    { cwd, timeoutMs: GIT_TIMEOUT_MS, signal },
  );

  const files = new Set<string>();
  addLines(files, tracked.stdout);
  if (untracked.ok) {
    addLines(files, untracked.stdout);
  }
  return Array.from(files).sort();
}

/** 兜底：复用 Workspace 的懒遍历（已应用默认忽略目录）。 */
async function listViaWorkspace(workspace: Workspace, signal?: AbortSignal): Promise<string[]> {
  const files: string[] = [];
  for await (const file of workspace.walkFiles(".")) {
    if (signal?.aborted) break;
    files.push(file.path);
  }
  files.sort();
  return files;
}

function addLines(set: Set<string>, output: string): void {
  const lines = output.split(/\r?\n/u);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      // git 在非 git-quoted 配置下可能对特殊字符加引号；这里先做最小处理，
      // 去掉首尾引号。更完整的 unquoting 留到确有需求时再做。
      set.add(trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed);
    }
  }
}

/**
 * 为文件列表补齐所有父目录条目。
 *
 * 例如 "src/auth/service.ts" 会产生 "src/" 和 "src/auth/" 两个目录条目（若尚未出现）。
 * 目录条目让用户可以模糊匹配并直接跳转到一个目录。
 */
export function withParentDirectories(files: string[]): IndexedPath[] {
  const entries: IndexedPath[] = [];
  const seen = new Set<string>();

  const add = (path: string, isDirectory: boolean) => {
    const key = isDirectory && !path.endsWith("/") ? `${path}/` : path;
    if (!seen.has(key)) {
      seen.add(key);
      entries.push({ path: key, isDirectory });
    }
  };

  for (const file of files) {
    // 归一化分隔符：统一用 /（Windows 上 git 也输出 /）。
    const normalized = file.replace(/\\/gu, "/");
    const parts = normalized.split("/");
    let prefix = "";
    // 到 parts.length - 1 为止，逐级累积父目录。
    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix.length === 0 ? parts[i] as string : `${prefix}/${parts[i]}`;
      add(prefix, true);
    }
    add(normalized, false);
  }

  return entries;
}

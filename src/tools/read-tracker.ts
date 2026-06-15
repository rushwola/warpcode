import { createHash } from "node:crypto";

export type ReadFileSnapshot = {
  /** workspace 相对路径，作为当前 session 内查找快照的稳定 key。 */
  path: string;

  /**
   * 完整文件内容的哈希。
   *
   * 写入前会重新读取磁盘文件并计算哈希；如果和这里记录的不一致，说明文件在 read 后
   * 被用户或其他进程改过，写入工具应拒绝继续修改。
   */
  contentHash: string;

  /** read_file 当时读取到的完整文件字节数，用于 metadata、调试和后续 UI 展示。 */
  sizeBytes: number;

  /** 记录快照的时间，主要用于 session log、调试和后续可能的过期策略。 */
  readAt: string;
};

/**
 * 记录当前 session 中完整 read_file 产生的文件快照。
 *
 * v0.4 用它实现 read-before-write 和 staleness check：模型只有完整读取过某个文件，
 * 后续 edit_file / write_file 才能基于这个快照判断文件是否仍是模型看过的版本。
 */
export class ReadTracker {
  private readonly snapshots = new Map<string, ReadFileSnapshot>();

  /**
   * 记录一次完整 read_file 的读取快照。
   *
   * 只有非截断的 read_file 结果才应该调用这个方法；截断内容不能代表完整文件版本。
   */
  rememberRead(path: string, content: string, sizeBytes: number): ReadFileSnapshot {
    const snapshot: ReadFileSnapshot = {
      path: normalizeSnapshotPath(path),
      contentHash: hashContent(content),
      sizeBytes,
      readAt: new Date().toISOString(),
    };

    this.snapshots.set(snapshot.path, snapshot);
    return snapshot;
  }

  /**
   * 获取某个路径最近一次完整 read_file 的快照。
   *
   * 返回 undefined 表示当前 session 还没有完整读取过该文件，写入工具应拒绝修改已有文件。
   */
  getSnapshot(path: string): ReadFileSnapshot | undefined {
    return this.snapshots.get(normalizeSnapshotPath(path));
  }

  /** 写入成功后用新内容刷新快照，便于同一 session 连续编辑同一文件。 */
  updateAfterWrite(path: string, content: string, sizeBytes: number): ReadFileSnapshot {
    return this.rememberRead(path, content, sizeBytes);
  }

  /** 清理某个文件快照，主要用于后续扩展和测试。 */
  forget(path: string): void {
    this.snapshots.delete(normalizeSnapshotPath(path));
  }

  /** 清空所有快照，主要用于测试或 /clear 之类的会话重置场景。 */
  clear(): void {
    this.snapshots.clear();
  }
}

export function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function normalizeSnapshotPath(path: string): string {
  return path === "." ? path : path.replaceAll("\\", "/").replace(/^\.\//u, "");
}

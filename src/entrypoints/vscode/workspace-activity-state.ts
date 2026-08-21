/**
 * v1.2.1 PR 5（纯状态机）：workspaceActivity 状态机。
 *
 * 不依赖 vscode——可独立单元测试。跟踪器（workspace-activity.ts）作为适配层
 * 把 vscode 事件桥接到本状态机。
 *
 * 状态变化时调 `onChange(currentSnapshot)`——tracker 上层用此回调把状态推给 runtime。
 */
const RECENT_LIMIT = 10;

import type { WorkspaceActivity } from "../../runtime/types.js";

export class WorkspaceActivityState {
  activeEditor: WorkspaceActivity["activeEditor"] = null;
  recentFiles: WorkspaceActivity["recentFiles"] = [];

  constructor(private readonly onChange: (activity: WorkspaceActivity) => void) {}

  current(): WorkspaceActivity {
    return {
      activeEditor: this.activeEditor,
      recentFiles: this.recentFiles,
    };
  }

  /**
   * 把 active 编辑器设为给定文件。
   * 同一 path 重复设置（移动光标）跳过 emit——lastBroadcastKey 比对。
   * null 表示切到非文件 URI（保留 recentFiles）。
   */
  setActiveEditor(path: string | null, languageId: string = "", line: number = 0, column: number = 0): void {
    if (path === null) {
      this.activeEditor = null;
      this.emit();
      return;
    }
    if (this.activeEditor?.path === path) {
      // 同一文件：cursor move 不刷新 line/column——避免抖动
      return;
    }
    this.activeEditor = { path, languageId, line, column };
    this.pushRecent(path);
    this.emit();
  }

  /**
   * 文档被打开（用户点击文件树、grep 打开、其他侧栏打开）。
   * 仅 push 到 recentFiles；不强制改 activeEditor。
   */
  recordOpen(path: string): void {
    this.pushRecent(path);
    if (this.activeEditor?.path !== path) {
      this.emit();
    }
  }

  private pushRecent(path: string): void {
    const now = Date.now();
    const idx = this.recentFiles.findIndex((r) => r.path === path);
    if (idx >= 0) {
      // 已存在：移到最前，更新 openedAt
      this.recentFiles = [
        { path, openedAt: now },
        ...this.recentFiles.slice(0, idx),
        ...this.recentFiles.slice(idx + 1),
      ];
      return;
    }
    this.recentFiles = [{ path, openedAt: now }, ...this.recentFiles].slice(0, RECENT_LIMIT);
  }

  private emit(): void {
    this.onChange(this.current());
  }
}

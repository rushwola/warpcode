/**
 * v1.2.1 PR 5：VSCode 活动编辑器 + 最近打开文件追踪器。
 *
 * 监听 `vscode.window.onDidChangeActiveTextEditor` 与 `vscode.workspace.onDidOpenTextDocument`，
 * 把活动状态喂给 `WorkspaceActivityState`（纯状态机，独立测试）。
 *
 * 关键守卫：
 *  - 同一文件连续触发（VSCode 切光标也会触发 active editor 切换）不重复广播
 *  - 切到非文件 URI（output:xxx、untitled:xxx）保留 recentFiles 但 activeEditor 置 null
 *
 * 边界：tracker 完全在入口层（src/entrypoints/vscode/），不接触 runtime/ 或 kernel/。
 */
import * as vscode from "vscode";

import type { WorkspaceActivity } from "../../runtime/types.js";
import { WorkspaceActivityState } from "./workspace-activity-state.js";

/**
 * VSCode 适配层：把 vscode 事件桥接到纯状态机。
 */
export class WorkspaceActivityTracker {
  private readonly state: WorkspaceActivityState;

  constructor(onChange: (activity: WorkspaceActivity) => void) {
    this.state = new WorkspaceActivityState(onChange);
  }

  /** 当前状态（assembler 读使用）。 */
  current(): WorkspaceActivity {
    return this.state.current();
  }

  /**
   * 订阅编辑器事件。返回 Disposable 让调用方推到 context.subscriptions。
   */
  attach(context: vscode.ExtensionContext): vscode.Disposable {
    const disposables: vscode.Disposable[] = [];

    disposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (!editor || editor.document.uri.scheme !== "file") {
          this.state.setActiveEditor(null);
          return;
        }
        const relPath = vscode.workspace.asRelativePath(editor.document.uri);
        this.state.setActiveEditor(
          relPath,
          editor.document.languageId,
          editor.selection.active.line + 1,
          editor.selection.active.character + 1,
        );
      }),
    );

    disposables.push(
      vscode.workspace.onDidOpenTextDocument((doc) => {
        if (doc.uri.scheme !== "file") return;
        const relPath = vscode.workspace.asRelativePath(doc.uri);
        this.state.recordOpen(relPath);
      }),
    );

    // 启动时若已有活动编辑器，立即初始化
    const initial = vscode.window.activeTextEditor;
    if (initial && initial.document.uri.scheme === "file") {
      const relPath = vscode.workspace.asRelativePath(initial.document.uri);
      this.state.setActiveEditor(
        relPath,
        initial.document.languageId,
        initial.selection.active.line + 1,
        initial.selection.active.character + 1,
      );
    }

    return vscode.Disposable.from(...disposables);
  }

  /** 测试用：暴露内部状态机（仅 tracked 子类用）。 */
  getState(): WorkspaceActivityState {
    return this.state;
  }
}

/**
 * TUI 入口：组装 Ink App + InteractionPort + RuntimeToUiAdapter。
 *
 * 与 CLI 的 runCliRuntime 对应，是 TUI 模式的入口函数。
 */

import process from "node:process";
import React from "react";
import { render } from "ink";
import type { AgentRuntime } from "../../runtime/agent-runtime.js";
import { RuntimeToUiAdapter } from "../shared/ui-adapter.js";
import type {
  InteractionPort,
  UiEvent,
  UserInputEvent,
} from "../shared/interaction-port.js";
import { App } from "./app.js";

/**
 * 检测是否运行在 macOS 自带 Terminal.app 下。
 *
 * Terminal.app 对 IME（中文/日文输入法）+ TUI raw mode 的组合有已知 bug，
 * 切换输入法时可能触发 Terminal 自身崩溃（HIToolbox 内存错误）。
 * 我们无法修复 Apple 的 bug，但能在启动时提醒用户，引导用 CLI 模式或换终端。
 */
function warnAboutTerminalApp(): void {
  if (process.platform !== "darwin") return;
  const termProgram = process.env.TERM_PROGRAM ?? "";
  // Apple Terminal.app sets TERM_PROGRAM=Apple_Terminal. iTerm2 sets it to "iTerm.app".
  if (termProgram === "Apple_Terminal") {
    // 用 stderr 打印，避免污染可能的 stdout 管道；只在 TTY 下显示（非脚本/管道）。
    if (process.stderr.isTTY) {
      process.stderr.write(
        "\n[warn] macOS Terminal.app + TUI + 中文输入法有已知冲突，切输入法时可能导致 Terminal 崩溃。\n" +
          "       如遇此问题，请改用 `warpcode cli`、或换用 iTerm2/WezTerm/Ghostty。\n" +
          "       详见 docs/troubleshooting.md。\n\n",
      );
    }
  }
}

/**
 * TUI 专用的 InteractionPort 实现。
 *
 * 使用队列 + Promise 模式桥接 React 组件状态和 async iterable：
 * - emit() 从 adapter 方向推送 UiEvent，供 React hook 消费
 * - sendInput() 从 React 组件方向推送 UserInputEvent，供 adapter 的 for-await 消费
 */
export class TuiInteractionPort implements InteractionPort {
  // ─── UiEvent 队列（adapter → React） ──────────
  private uiEventQueue: UiEvent[] = [];
  private uiEventResolvers: Array<(event: UiEvent) => void> = [];

  // ─── UserInputEvent 队列（React → adapter） ───
  private inputQueue: UserInputEvent[] = [];
  private inputResolvers: Array<
    (result: IteratorResult<UserInputEvent>) => void
  > = [];

  private closed = false;

  /**
   * 用户输入事件流（adapter 用 for-await 消费）。
   */
  readonly input: AsyncIterable<UserInputEvent> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        if (this.inputQueue.length > 0) {
          return Promise.resolve({
            value: this.inputQueue.shift()!,
            done: false,
          });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve) => {
          this.inputResolvers.push(resolve);
        });
      },
    }),
  };

  /**
   * adapter 调用：向 TUI 发送 UI 展示事件。
   * React 组件通过 onUiEvent 回调接收。
   */
  emit(event: UiEvent): void {
    if (this.closed) return;
    if (this.uiEventResolvers.length > 0) {
      this.uiEventResolvers.shift()!(event);
    } else {
      this.uiEventQueue.push(event);
    }
  }

  /**
   * React 组件调用：从 TUI 拉取 UiEvent。
   * 返回下一个待处理事件，或在没有事件时返回 null（非阻塞）。
   */
  pollUiEvent(): UiEvent | null {
    if (this.uiEventQueue.length > 0) {
      return this.uiEventQueue.shift()!;
    }
    return null;
  }

  /**
   * React 组件调用：等待下一个 UiEvent（阻塞模式，用于 hook 的异步循环）。
   */
  async nextUiEvent(): Promise<UiEvent | null> {
    if (this.uiEventQueue.length > 0) {
      return this.uiEventQueue.shift()!;
    }
    if (this.closed) return null;
    return new Promise((resolve) => {
      this.uiEventResolvers.push(resolve);
    });
  }

  /**
   * React 组件调用：向 adapter 发送用户输入事件。
   */
  sendInput(event: UserInputEvent): void {
    if (this.closed) return;
    if (this.inputResolvers.length > 0) {
      this.inputResolvers.shift()!({ value: event, done: false });
    } else {
      this.inputQueue.push(event);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const r of this.inputResolvers) {
      r({ value: undefined, done: true });
    }
    this.inputResolvers = [];
    this.uiEventResolvers = [];
    this.inputQueue = [];
    this.uiEventQueue = [];
  }
}

/**
 * 启动 TUI 模式。
 *
 * 流程：
 * 1. 创建 TuiInteractionPort 和 RuntimeToUiAdapter
 * 2. 渲染 Ink App 组件
 * 3. 等待 adapter.start() 完成（用户退出或中断）
 * 4. 清理：unmount Ink → close runtime → close port
 */
export async function runTuiRuntime(runtime: AgentRuntime): Promise<void> {
  warnAboutTerminalApp();
  const port = new TuiInteractionPort();
  const adapter = new RuntimeToUiAdapter(runtime, port);

  let unmount: (() => void) | null = null;

  const handleExit = () => {
    port.sendInput({ type: "interrupt" });
  };

  // 渲染 Ink 根组件
  const { unmount: unmountFn } = render(
    React.createElement(App, {
      runtime,
      port,
      onExit: handleExit,
    }),
  );
  unmount = unmountFn;

  try {
    // adapter.start() 阻塞直到收到 interrupt/exit 或 input 流结束
    await adapter.start();
  } finally {
    // 清理
    adapter.stop();
    if (unmount) {
      unmount();
    }
    await port.close();
    await runtime.close();
  }
}

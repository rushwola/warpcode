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

const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";

/**
 * v0.17：在 macOS Terminal.app 下拦截 Ink 对光标的隐藏。
 *
 * 问题根因（见 docs/incidents/0001-tui-ime-crash-macos-terminal.md）：
 * Ink v5 在挂载时和每帧渲染时都会写 ESC[?25l 隐藏物理光标。macOS Terminal.app 的 IME
 * （五笔/拼音）在组字过程中依赖物理光标定位候选词窗口；光标被隐藏且持续被隐藏时，
 * HIToolbox 在创建 IME 菜单时触发 heap corruption 崩溃，整个 Terminal.app 闪退。
 *
 * 修复：monkey-patch process.stdout.write，在 Terminal.app 下吞掉 HIDE_CURSOR 序列，
 * 让光标始终可见。useCaretAnchor 会把它停到输入框 caret 位置，IME 可以正常工作。
 * 其他终端（iTerm2/VSCode 等）不受影响。
 */
function patchStdoutForTerminalApp(): () => void {
  if (process.platform !== "darwin") return () => {};
  if (process.env.TERM_PROGRAM !== "Apple_Terminal") return () => {};
  if (!process.stdout.isTTY) return () => {};

  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (typeof chunk === "string" && chunk.includes(HIDE_CURSOR)) {
      chunk = chunk.split(HIDE_CURSOR).join("");
      if (!chunk) return true;
    }
    return originalWrite(chunk as string, ...(rest as []));
  }) as typeof process.stdout.write;

  // 立即显示光标并定位到屏幕底部（兜底）
  originalWrite(SHOW_CURSOR);

  return () => {
    process.stdout.write = originalWrite;
  };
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
  const restoreStdout = patchStdoutForTerminalApp();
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
    restoreStdout();
    await port.close();
    await runtime.close();
  }
}

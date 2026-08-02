/**
 * TUI 根组件。
 *
 * 单流式布局（参考 Claude Code）：
 * ┌─────────────────────────────────────────┐
 * │ MessageList (flexGrow=1, sticky scroll) │
 * │  ❯ 用户消息                              │
 * │  ⠋ Thinking… · 0.8s · 120 tok           │
 * │  助手回复（流式文本）                     │
 * │  ✓ read_file src/foo.ts (150ms)          │
 * ├─────────────────────────────────────────┤
 * │ ❯ 多行输入框                              │
 * │   Shift+Enter 换行，Enter 发送            │
 * └─────────────────────────────────────────┘
 */

import React, { useCallback, useEffect, useState } from "react";
import { Box, Text, useInput, useStdout } from "ink";
import type { AgentRuntime } from "../../runtime/agent-runtime.js";
import type { TuiInteractionPort } from "./index.js";
import { useUiEvents } from "./hooks/use-ui-events.js";
import { useTerminalSize } from "./hooks/use-terminal-size.js";
import { useCaretAnchor } from "./hooks/use-caret-anchor.js";
import {
  applyEvent,
  createInitialState,
  clearMessages,
  scrollChat,
  scrollToBottom,
} from "./state.js";
import type { UiEvent } from "../shared/interaction-port.js";
import { convertHistoryToMessages } from "./history-loader.js";
import { MessageList } from "./components/message-list.js";
import { Spinner } from "./components/spinner.js";
import { PromptInput } from "./components/prompt-input.js";
import { TodoPanel } from "./components/todo-panel.js";
import { parseMouseEvents, containsMouseEvents, ENABLE_MOUSE, DISABLE_MOUSE } from "../shared/mouse-events.js";
import { useStdin } from "ink";
import { HELP_TEXT } from "../shared/help-text.js";
import type { PermissionMode } from "../../permissions/types.js";

type AppProps = {
  readonly runtime: AgentRuntime;
  readonly port: TuiInteractionPort;
  readonly onExit: () => void;
};

export function App({ runtime, port, onExit }: AppProps) {
  const { columns, rows } = useTerminalSize();
  const { stdin } = useStdin();
  const { stdout } = useStdout();

  // v0.17：记录输入框 caret 的屏幕位置，传给 useCaretAnchor 修复 IME 崩溃。
  const [caret, setCaret] = useState<{ line: number; col: number; linesCount: number } | null>(null);

  // 启用鼠标追踪（滚轮支持）。
  // v0.17：macOS Terminal.app 下，1002（按钮事件+拖拽）疑似与 IME 冲突导致闪退，
  // 只启用 1000（点击）和 1006（SGR 编码），跳过 1002。滚轮在 SGR 下仍可工作。
  useEffect(() => {
    if (!stdin || !stdin.isTTY) return;
    const isAppleTerminal =
      process.platform === "darwin" && process.env.TERM_PROGRAM === "Apple_Terminal";
    if (isAppleTerminal) {
      // 1000 = 点击/按钮，1006 = SGR 编码；不启用 1002（按钮+移动）
      stdin.write("\x1b[?1000h\x1b[?1006h");
      return () => {
        stdin.write("\x1b[?1006l\x1b[?1000l");
      };
    }
    stdin.write(ENABLE_MOUSE);
    return () => {
      stdin.write(DISABLE_MOUSE);
    };
  }, [stdin]);

  const [state, dispatch] = React.useReducer(
    (
      prev: ReturnType<typeof createInitialState>,
      event:
        | UiEvent
        | { type: "__clear" }
        | { type: "__scroll"; delta: number }
        | { type: "__scroll_bottom" }
        | { type: "__notice"; content: string },
    ) => {
      if (event.type === "__clear") return clearMessages(prev);
      if (event.type === "__scroll") return scrollChat(prev, event.delta);
      if (event.type === "__scroll_bottom") return scrollToBottom(prev);
      if (event.type === "__notice") {
        // 本地 notice 消息：/help 等命令输出直接追加到消息流，不经过 runtime。
        // id 用时间戳+随机后缀，避免和 server 侧 id 冲突。
        const id = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        return {
          ...prev,
          seq: prev.seq + 1,
          messages: [
            ...prev.messages,
            { id, kind: "notice" as const, content: event.content },
          ],
        };
      }
      return applyEvent(prev, event);
    },
    undefined,
    () => {
      // resume session 时把历史 LlmMessage[] 转为 TUI Message[]
      const history = runtime.getMessages();
      const initialMessages = convertHistoryToMessages(history);
      return createInitialState({
        turnCount: runtime.getTurnCount(),
        usage: runtime.getUsage(),
        todos: runtime.getTodos(),
        activeSkill: runtime.getActiveSkillName(),
        // v0.16.1：resume 后若仍处于 plan 模式，UI 立即显示指示器。
        currentMode: runtime.getPermissionMode(),
        initialMessages,
      });
    },
  );

  // Spinner 帧动画
  const [spinnerFrame, setSpinnerFrame] = useState(0);
  useEffect(() => {
    if (!state.spinner.active) return;
    const timer = setInterval(() => {
      setSpinnerFrame((f) => f + 1);
    }, 80);
    return () => clearInterval(timer);
  }, [state.spinner.active]);

  // 订阅 UiEvent
  const handleUiEvent = useCallback((event: UiEvent) => {
    dispatch(event);
  }, []);
  useUiEvents(port, handleUiEvent);

  // 鼠标滚轮
  const scrollStep = Math.max(2, Math.floor(rows / 4));

  useInput((input, key) => {
    // ── 鼠标滚轮 ──
    if (containsMouseEvents(input)) {
      const events = parseMouseEvents(input);
      for (const ev of events) {
        if (ev.type === "wheel_up") {
          dispatch({ type: "__scroll", delta: scrollStep });
        } else if (ev.type === "wheel_down") {
          dispatch({ type: "__scroll", delta: -scrollStep });
        }
      }
      return;
    }

    // ── 权限响应 A/D ──
    const activePerm = state.messages.find(
      (m) => m.kind === "permission" && !m.permissionResolved,
    );
    if (activePerm) {
      if (input === "a" || input === "A") {
        if (activePerm.permissionId) {
          port.sendInput({
            type: "permission_response",
            requestId: activePerm.permissionId,
            approved: true,
          });
        }
        return;
      }
      if (input === "d" || input === "D") {
        if (activePerm.permissionId) {
          port.sendInput({
            type: "permission_response",
            requestId: activePerm.permissionId,
            approved: false,
          });
        }
        return;
      }
      return;
    }

    // ── Ctrl+C 退出 ──
    if (key.ctrl && input === "c") {
      onExit();
      return;
    }

    // ── 全局滚动快捷键 ──
    const pageSize = Math.max(3, Math.floor(rows / 2));
    if (key.pageUp || (key.ctrl && input === "v")) {
      dispatch({ type: "__scroll", delta: pageSize });
      return;
    }
    if (key.pageDown) {
      dispatch({ type: "__scroll", delta: -pageSize });
      return;
    }
    // End key (ESC[F) — scroll to bottom
    if (input === "\x1b[F") {
      dispatch({ type: "__scroll_bottom" });
      return;
    }
  });

  // ── 用户提交消息 ──
  const handleSubmit = useCallback(
    (text: string) => {
      if (text.startsWith("/")) {
        if (text === "/exit") {
          onExit();
          return;
        }
        if (text === "/help") {
          dispatch({ type: "__notice", content: HELP_TEXT });
          return;
        }
        // 通用 /mode <name>：和 /plan、/normal 同一层，允许切到所有权限模式。
        if (text === "/mode" || text.startsWith("/mode ")) {
          const target = text.slice("/mode".length).trim();
          const valid: PermissionMode[] = [
            "default",
            "acceptEdits",
            "plan",
            "bypassPermissions",
            "dontAsk",
          ];
          if (!target || !(valid as string[]).includes(target)) {
            dispatch({
              type: "__notice",
              content: `Usage: /mode <${valid.join("|")}>`,
            });
          } else {
            port.sendInput({ type: "set_mode", mode: target as PermissionMode });
          }
          return;
        }
        if (text === "/clear") {
          dispatch({ type: "__clear" });
          port.sendInput({ type: "command", command: "clear" });
          return;
        }
        if (text === "/skill list") {
          port.sendInput({ type: "command", command: "skill_list" });
          return;
        }
        if (text === "/skill unload") {
          port.sendInput({ type: "command", command: "skill_unload" });
          return;
        }
        if (text.startsWith("/skill ")) {
          const name = text.slice("/skill ".length).trim();
          if (name && name !== "list" && name !== "unload") {
            port.sendInput({ type: "load_skill", name });
            return;
          }
        }
        // v0.16.1：/normal 切回默认模式。
        if (text === "/normal") {
          port.sendInput({ type: "set_mode", mode: "default" });
          return;
        }
        // /plan 进入只读规划模式；/plan <text> 先进入模式再发送用户消息。
        if (text === "/plan" || text.startsWith("/plan ")) {
          port.sendInput({ type: "set_mode", mode: "plan" });
          const rest = text.slice("/plan".length).trim();
          if (rest) {
            port.sendInput({ type: "user_message", text: rest });
          }
          return;
        }
      }
      port.sendInput({ type: "user_message", text });
    },
    [port, onExit],
  );

  // ── 终端尺寸检查 ──
  if (columns < 40 || rows < 10) {
    return (
      <Box flexDirection="column" padding={1}>
        <Text color="red" bold>Terminal too small</Text>
        <Text>Please resize to at least 40×10.</Text>
        <Text> </Text>
        <Text dimColor>Press Ctrl+C to exit.</Text>
      </Box>
    );
  }

  // 计算高度
  const hasRunningTool = state.messages.some((m) => m.kind === "tool" && m.toolStatus === "running");
  // v0.16.1：Plan Mode 时空闲也显示一行只读指示器，需要预留高度。
  const spinnerHeight = state.spinner.active || hasRunningTool || state.currentMode === "plan" ? 1 : 0;
  // TodoPanel: header + each todo item
  const todoHeight = state.todos.length > 0 ? state.todos.length + 1 : 0;

  const permissionActive = state.messages.some(
    (m) => m.kind === "permission" && !m.permissionResolved,
  );

  // PromptInput 实际高度：
  //   正常：2 边框 + 3 最小行（或 caret.linesCount 中较大者）
  //   权限框：1 行 + 2 边框 = 3
  // caret?.linesCount 由 PromptInput 上报；未上报时用最小值 5。
  const promptHeight = permissionActive
    ? 3
    : 2 + Math.max(3, caret?.linesCount ?? 3);
  const messageListHeight = Math.max(3, rows - spinnerHeight - todoHeight - promptHeight - 1);

  // v0.17：把物理光标停在输入框 caret 位置，修复 macOS Terminal.app + IME 崩溃。
  // PromptInput 外层 Box paddingX=1 + 单边框 = 左偏移 2 列；行内 "❯ " 前缀 2 列。
  useCaretAnchor(
    {
      rows,
      promptHeight,
      caretLine: caret?.line ?? 0,
      caretCol: caret?.col ?? 0,
      // Layout: outer Box paddingX=1 (1) + border (1) + inner paddingX=1 (1) + "❯ " prefix (2) = 5
      leftPadding: 5,
      hidden: permissionActive || state.spinner.active || !caret,
    },
    stdout,
  );

  return (
    <Box flexDirection="column" height={rows} width={columns}>
      {/* 消息区：flexGrow 占据剩余空间，flexShrink 允许压缩 */}
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <MessageList
          messages={state.messages}
          width={columns}
          height={messageListHeight}
          scrollOffset={state.scrollOffset}
          pendingNewMessages={state.pendingNewMessages}
          spinnerFrame={spinnerFrame}
          onJumpToBottom={() => dispatch({ type: "__scroll_bottom" })}
        />
      </Box>

      {/* Spinner 状态行：固定高度，不被压缩 */}
      <Box paddingX={1} flexShrink={0}>
        <Spinner
          spinner={state.spinner}
          usage={state.usage}
          todos={state.todos}
          activeSkill={state.activeSkill}
          currentMode={state.currentMode}
          width={columns - 2}
        />
      </Box>

      {/* Todo 列表：有 todo 时显示，固定高度不被压缩 */}
      <TodoPanel todos={state.todos} width={columns - 2} />

      {/* 输入框：固定高度，绝不被压缩 */}
      <Box paddingX={1} flexShrink={0}>
        <PromptInput
          disabled={state.status === "waiting_permission" || state.spinner.active}
          permissionActive={permissionActive}
          history={state.inputHistory}
          width={columns - 2}
          onSubmit={handleSubmit}
          onCaretMove={setCaret}
        />
      </Box>
    </Box>
  );
}

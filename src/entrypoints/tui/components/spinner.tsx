/**
 * Spinner 组件：状态行。
 *
 * 仅在 agent 工作时显示，展示：
 * - 帧动画 spinner
 * - 当前动作动词（"Thinking…"、"Reading files…"）
 * - 已用时间
 * - token 计数
 * - Todo 摘要（如有）
 * - 活跃技能（如有）
 */

import React, { useEffect, useState } from "react";
import { Box, Text } from "ink";
import type { TuiAppState } from "../state.js";
import { SPINNER_FRAMES, formatElapsed, formatTokens, truncate } from "../format.js";
import { getTodoStats } from "../format.js";
import type { PermissionMode } from "../../../runtime/types.js";

type Props = {
  readonly spinner: TuiAppState["spinner"];
  readonly usage: TuiAppState["usage"];
  readonly todos: TuiAppState["todos"];
  readonly activeSkill: string | null;
  readonly currentMode: PermissionMode;
  readonly width: number;
};

const FRAME_INTERVAL_MS = 80; // ~12fps

export function Spinner({ spinner, usage, todos, activeSkill, currentMode, width }: Props) {
  const [frame, setFrame] = useState(0);
  const [completionMsg, setCompletionMsg] = useState<string | null>(null);

  // 帧动画
  useEffect(() => {
    if (!spinner.active) return;
    const timer = setInterval(() => {
      setFrame((f) => (f + 1) % SPINNER_FRAMES.length);
    }, FRAME_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [spinner.active]);

  // 完成后显示 "✓ Done" 2 秒
  useEffect(() => {
    if (!spinner.active && spinner.verb && spinner.startTime > 0) {
      const elapsed = Date.now() - spinner.startTime;
      const msg = `✓ ${truncate(spinner.verb, 20)} · ${formatElapsed(elapsed)} · ${formatTokens(usage.totalTokens)} tok`;
      setCompletionMsg(msg);
      const timer = setTimeout(() => setCompletionMsg(null), 2000);
      return () => clearTimeout(timer);
    }
  }, [spinner.active, spinner.verb, spinner.startTime, usage.totalTokens]);

  // 完成消息
  if (completionMsg) {
    return (
      <Box>
        <Text color="green" dimColor>{completionMsg}</Text>
      </Box>
    );
  }

  // 非活动状态：spinner 不显示，但 Plan Mode 指示器常驻，
  // 让用户在 agent 空闲（等待输入）时也能看到自己处于只读规划模式。
  if (!spinner.active || !spinner.verb) {
    if (currentMode === "plan") {
      return (
        <Box>
          <Text color="blue" dimColor>⏸ Plan Mode — read-only</Text>
        </Box>
      );
    }
    return null;
  }

  const elapsed = Date.now() - spinner.startTime;
  const frameChar = SPINNER_FRAMES[frame % SPINNER_FRAMES.length];

  // 根据耗时变色：<10s 青色，10-30s 黄色，>30s 红色
  let color = "cyan";
  if (elapsed > 30000) color = "red";
  else if (elapsed > 10000) color = "yellow";

  const parts: string[] = [];
  // v0.16.1：Plan Mode 时在状态行最前面显示蓝灰色指示器（参考 Claude Code）。
  if (currentMode === "plan") {
    parts.push("⏸ Plan Mode ·");
  }
  parts.push(`${frameChar} ${spinner.verb}…`);
  parts.push(` · ${formatElapsed(elapsed)}`);
  parts.push(` · ${formatTokens(usage.totalTokens)} tok`);

  if (todos.length > 0) {
    const stats = getTodoStats(todos);
    parts.push(` · 📋 ${stats.completed}/${stats.total}`);
  }

  if (activeSkill) {
    parts.push(` · ${truncate(activeSkill, 15)}`);
  }

  let text = parts.join("");
  if (text.length > width - 2) {
    text = text.slice(0, width - 3) + "…";
  }

  return (
    <Box>
      <Text color={color}>{text}</Text>
    </Box>
  );
}

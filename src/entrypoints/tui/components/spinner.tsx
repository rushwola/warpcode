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

type Props = {
  readonly spinner: TuiAppState["spinner"];
  readonly usage: TuiAppState["usage"];
  readonly todos: TuiAppState["todos"];
  readonly activeSkill: string | null;
  readonly width: number;
};

const FRAME_INTERVAL_MS = 80; // ~12fps

export function Spinner({ spinner, usage, todos, activeSkill, width }: Props) {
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

  // 非活动状态不显示
  if (!spinner.active || !spinner.verb) {
    return null;
  }

  const elapsed = Date.now() - spinner.startTime;
  const frameChar = SPINNER_FRAMES[frame % SPINNER_FRAMES.length];

  // 根据耗时变色：<10s 青色，10-30s 黄色，>30s 红色
  let color = "cyan";
  if (elapsed > 30000) color = "red";
  else if (elapsed > 10000) color = "yellow";

  const parts: string[] = [];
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

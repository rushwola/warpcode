/**
 * TodoPanel 组件：显示当前任务列表。
 *
 * 在 spinner 和输入框之间显示，只在有 todo 时渲染。
 * 紧凑格式，每项一行：图标 + 内容。
 * - pending:   ○
 * - in_progress: ● (黄色)
 * - completed: ✓ (绿色 dim)
 */

import React from "react";
import { Box, Text } from "ink";
import type { TodoItem } from "../../../runtime/types.js";

type Props = {
  readonly todos: TodoItem[];
  readonly width: number;
};

export function TodoPanel({ todos, width }: Props) {
  if (todos.length === 0) return null;

  const completed = todos.filter((t) => t.status === "completed").length;

  return (
    <Box flexDirection="column" paddingX={1}>
      <Text dimColor>
        ── Tasks ({completed}/{todos.length}) ──
      </Text>
      {todos.map((todo, i) => {
        let icon = "○";
        let color: string | undefined;
        let dim = false;

        if (todo.status === "in_progress") {
          icon = "●";
          color = "yellow";
        } else if (todo.status === "completed") {
          icon = "✓";
          color = "green";
          dim = true;
        }

        return (
          <Box key={i}>
            <Text color={color} dimColor={dim}>
              {"  "}{icon}{" "}
            </Text>
            <Text color={color} dimColor={dim} wrap="truncate">
              {todo.content}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}

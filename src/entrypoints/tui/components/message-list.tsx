/**
 * MessageList 组件：单流式消息列表。
 *
 * 长文本处理：
 * - 不手动折行（避免中文/emoji 宽度计算错误）
 * - 使用 Ink 内置的 wrap="wrap"，由终端按实际宽度自动换行
 * - truncateByWidth 只用于工具摘要等需要单行显示的短文本
 *
 * 滚动：
 * - 以"消息"为单位做窗口裁剪，不精确到行
 * - 消息内部的换行由 Ink 自动处理
 * - sticky scroll：scrollOffset=0 时新消息自动到底部
 */

import React from "react";
import { Box, Text } from "ink";
import type { Message } from "../state.js";
import { SPINNER_FRAMES, truncateByWidth, stringWidth } from "../format.js";

type Props = {
  readonly messages: Message[];
  readonly width: number;
  readonly height: number;
  readonly scrollOffset: number;
  readonly pendingNewMessages: number;
  readonly spinnerFrame: number;
  readonly onJumpToBottom: () => void;
};

export function MessageList({
  messages,
  width,
  height,
  scrollOffset,
  pendingNewMessages,
  spinnerFrame,
}: Props) {
  const contentWidth = Math.max(20, width - 4);

  // 估算每条消息占多少行（用于滚动窗口）
  // 这里用粗略估算，实际换行由 Ink 处理
  const estimateLines = (msg: Message): number => {
    switch (msg.kind) {
      case "user":
        return Math.max(1, Math.ceil(stringWidth(msg.content) / contentWidth));
      case "assistant": {
        if (!msg.content) return 0;
        // 按 \n 分段，每段按宽度估算
        return msg.content.split("\n").reduce((acc, para) => {
          return acc + Math.max(1, Math.ceil(stringWidth(para) / contentWidth));
        }, 0);
      }
      case "tool":
        return 1; // 工具调用始终单行（摘要已截断）
      case "permission": {
        const p = msg.permissionPrompt;
        if (!p) return 1;
        let lines = 4; // divider + title + message + divider
        if (p.diff) lines += Math.min(p.diff.split("\n").length, 20);
        if (p.command) lines += 1;
        if (p.path) lines += 1;
        if (p.query) lines += 1;
        if (p.url) lines += 1;
        if (!msg.permissionResolved) lines += 1; // A/D hint
        return lines;
      }
      case "error":
      case "notice":
        return 1;
      default:
        return 1;
    }
  };

  // 计算可见消息窗口
  // scrollOffset 是"距底部向上的行数"
  const lineCounts = messages.map(estimateLines);
  const totalLines = lineCounts.reduce((a, b) => a + b, 0);
  const maxOffset = Math.max(0, totalLines - height);

  // 从末尾反向找到第一个应该显示的消息
  let budget = height + Math.min(scrollOffset, maxOffset);
  let startIdx = messages.length - 1;
  while (startIdx > 0 && budget > 0) {
    budget -= lineCounts[startIdx]!;
    if (budget >= 0) startIdx--;
  }

  const visibleMessages = messages.slice(startIdx);

  return (
    <Box flexDirection="column" flexGrow={1} overflow="hidden" width={width}>
      {pendingNewMessages > 0 ? (
        <Box width={width}>
          <Text color="cyan">
            ↓ {pendingNewMessages} new message{pendingNewMessages > 1 ? "s" : ""} (press End)
          </Text>
        </Box>
      ) : null}

      {visibleMessages.map((msg) => (
        <MessageRow
          key={msg.id}
          msg={msg}
          contentWidth={contentWidth}
          spinnerFrame={spinnerFrame}
        />
      ))}
    </Box>
  );
}

/** 单条消息渲染 */
function MessageRow({
  msg,
  contentWidth,
  spinnerFrame,
}: {
  msg: Message;
  contentWidth: number;
  spinnerFrame: number;
}) {
  switch (msg.kind) {
    case "user":
      return (
        <Box width={contentWidth}>
          <Text color="green" bold>❯ </Text>
          <Box flexGrow={1}>
            <Text color="green" wrap="wrap">{msg.content}</Text>
          </Box>
        </Box>
      );

    case "assistant":
      if (!msg.content) return null;
      return (
        <Box flexDirection="column" width={contentWidth}>
          {msg.content.split("\n").map((para, i) => (
            <Text key={i} wrap="wrap">{para || " "}</Text>
          ))}
        </Box>
      );

    case "tool": {
      const frame = SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length];
      const toolName = msg.toolName ?? "tool";
      if (msg.toolStatus === "running") {
        const summary = truncateByWidth(
          msg.toolSummary ?? "",
          contentWidth - stringWidth(toolName) - 4,
        );
        return (
          <Text color="yellow">
            {frame} {toolName} {summary}…
          </Text>
        );
      }
      if (msg.toolStatus === "success") {
        const duration = msg.toolDuration ? ` (${msg.toolDuration}ms)` : "";
        const summary = truncateByWidth(
          msg.toolSummary ?? "",
          contentWidth - stringWidth(toolName) - stringWidth(duration) - 4,
        );
        return (
          <Text color="green" dimColor wrap="truncate">
            ✓ {toolName} {summary}{duration}
          </Text>
        );
      }
      return (
        <Text color="red" wrap="truncate">
          ✗ {toolName} {truncateByWidth(msg.content || "failed", contentWidth - toolName.length - 4)}
        </Text>
      );
    }

    case "permission": {
      const p = msg.permissionPrompt;
      if (!p) return null;

      // v0.16.1：exit_plan_mode 的计划审批卡片，展示计划全文 + Todo 步骤。
      if (p.toolName === "exit_plan_mode") {
        const todos = p.todos ?? [];
        return (
          <Box flexDirection="column" width={contentWidth}>
            <Text dimColor>{"─".repeat(Math.min(contentWidth, 50))}</Text>
            <Text color="blue" bold>📋 Plan to Implement</Text>
            {p.plan?.split("\n").map((line, i) => (
              <Text key={i} wrap="wrap">{line}</Text>
            ))}
            {todos.length > 0 && (
              <Box flexDirection="column" marginTop={1}>
                <Text bold>Tasks:</Text>
                {todos.map((t, i) => {
                  const marker = t.status === "in_progress" ? "●" : "○";
                  const color = t.status === "completed" ? "green" : undefined;
                  return (
                    <Text key={i} color={color}>
                      {"  "}{marker} {t.content}
                    </Text>
                  );
                })}
              </Box>
            )}
            {msg.permissionResolved ? (
              <Text color={msg.permissionApproved ? "green" : "red"} bold>
                {msg.permissionApproved
                  ? "  ✓ Plan approved — executing"
                  : "  ✗ Plan rejected — revise and resubmit"}
              </Text>
            ) : (
              <Text color="blue" bold>  [A] Approve &amp; Execute  [D] Reject</Text>
            )}
            <Text dimColor>{"─".repeat(Math.min(contentWidth, 50))}</Text>
          </Box>
        );
      }

      const title = p.kind === "hook_trust"
        ? "🔗 Hook Trust Required"
        : `⚠️ Permission Required: ${p.toolName}`;
      return (
        <Box flexDirection="column" width={contentWidth}>
          <Text dimColor>{"─".repeat(Math.min(contentWidth, 50))}</Text>
          <Text color="yellow" bold wrap="truncate">{title}</Text>
          {p.message.split("\n").map((line, i) => (
            <Text key={i} dimColor wrap="wrap">{line}</Text>
          ))}
          {p.diff ? (
            <Box flexDirection="column">
              {p.diff.split("\n").slice(0, 20).map((line, i) => {
                let color: string | undefined;
                if (line.startsWith("+")) color = "green";
                else if (line.startsWith("-")) color = "red";
                else if (line.startsWith("@@")) color = "cyan";
                return (
                  <Text key={i} color={color} dimColor={!color} wrap="truncate">
                    {line}
                  </Text>
                );
              })}
            </Box>
          ) : null}
          {p.command ? <Text color="yellow" wrap="truncate">  {p.command}</Text> : null}
          {p.riskLevel ? (
            <Text color={p.riskLevel === "dangerous" ? "red" : "yellow"}>
              Risk: {p.riskLevel}
            </Text>
          ) : null}
          {p.path ? <Text wrap="truncate">  {p.path}</Text> : null}
          {p.query ? <Text color="cyan" wrap="truncate">  {p.query}</Text> : null}
          {p.url ? <Text color="blue" wrap="truncate">  {p.url}</Text> : null}
          {msg.permissionResolved ? (
            <Text color={msg.permissionApproved ? "green" : "red"} bold>
              {msg.permissionApproved ? "  ✓ Approved" : "  ✗ Denied"}
            </Text>
          ) : (
            <Text color="yellow" bold>  [A] Approve  [D] Deny</Text>
          )}
          <Text dimColor>{"─".repeat(Math.min(contentWidth, 50))}</Text>
        </Box>
      );
    }

    case "error":
      return (
        <Box width={contentWidth}>
          <Text color="red" wrap="wrap">❌ {msg.content}</Text>
        </Box>
      );

    case "notice":
      return (
        <Box width={contentWidth}>
          <Text dimColor wrap="wrap">{msg.content}</Text>
        </Box>
      );

    default:
      return null;
  }
}

/**
 * TodoPanel —— 固定在输入框上方的任务进度面板。
 *
 * 数据来源是 runtime 的 todoUpdated 事件（全量覆盖语义）：模型每次调用 update_todo
 * 后，host 转发 {type:"todo_updated", items}，webview 用 items 整体替换本地 state。
 *
 * 设计要点：
 * - 空数组返回 null（不占位），全部完成时 runtime 会自动清空 todos，面板随之消失。
 * - 这是"当前任务状态"的实时视图，不是审计轨迹；timeline 里 update_todo 工具卡片
 *   仍保留（谁在什么时候改了任务），两者互补。
 * - 三种状态的图标/文案区分：
 *     pending     → ○ + content（普通前景色）
 *     in_progress → ● + activeForm（强调色；activeForm 是模型为"正在做"写的文案）
 *     completed   → ✓ + content（绿色 + 删除线 + 弱化色）
 * - 面板可点标题折叠，本地 state 控制，默认展开。
 */

import { h } from "preact";
import { useState } from "preact/hooks";
import type { TodoItem } from "../../../../runtime/types.js";
// components/ → webview/ → vscode/ → entrypoints/ → src/ → runtime/types

type Props = {
  items: TodoItem[];
};

export function TodoPanel({ items }: Props) {
  const [collapsed, setCollapsed] = useState(false);

  if (items.length === 0) return null;

  const completedCount = items.filter((t) => t.status === "completed").length;

  return h(
    "div",
    { class: "todo-panel", key: "todo-panel" },
    h(
      "button",
      {
        class: "todo-header",
        onClick: () => setCollapsed((c) => !c),
        title: collapsed ? "展开任务列表" : "折叠任务列表",
      },
      h("span", { class: "todo-chevron" }, collapsed ? "▶" : "▼"),
      h("span", null, `Tasks (${completedCount}/${items.length})`),
    ),
    collapsed
      ? null
      : h(
          "ul",
          { class: "todo-list" },
          items.map((item, i) => renderItem(item, i)),
        ),
  );
}

function renderItem(item: TodoItem, index: number) {
  if (item.status === "completed") {
    return h("li", { key: index, class: "todo-item todo-completed" }, [
      h("span", { class: "todo-icon todo-icon-done" }, "✓"),
      h("span", { class: "todo-text" }, item.content),
    ]);
  }
  if (item.status === "in_progress") {
    return h("li", { key: index, class: "todo-item todo-active" }, [
      h("span", { class: "todo-icon todo-icon-active" }, "●"),
      // 进行中优先显示 activeForm（"正在分析…"），缺省回退到 content。
      h("span", { class: "todo-text" }, item.activeForm || item.content),
    ]);
  }
  return h("li", { key: index, class: "todo-item todo-pending" }, [
    h("span", { class: "todo-icon todo-icon-pending" }, "○"),
    h("span", { class: "todo-text" }, item.content),
  ]);
}

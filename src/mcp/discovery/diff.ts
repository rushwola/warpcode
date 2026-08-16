/**
 * tools/list 结果差异计算（spec §9 tools/list_changed）。
 *
 * 收到 `notifications/tools/list_changed` 后，registry 重新 `tools/list`，用本模块
 * 算出新增/移除/变更的工具，再对 ToolRegistry 做最小改动（unregister 旧的、register
 * 新的），而不是整批注销重来——整批重来会让会话级 loadedMcpTools 集合里仍存在的工具
 * 在下一轮短暂消失，产生不必要的 schema 抖动和事件噪声。
 *
 * 本模块是纯函数：输入两个按名字索引的 descriptor 列表，输出 diff，不碰 registry。
 * 身份以 tool.name 为准；"变更"用浅结构比较（description/inputSchema/annotations/
 * alwaysLoad/searchHint）。
 */
import type { McpToolDescriptor } from "../types.js";

export type ToolDiff = {
  /** 上一轮没有、这一轮新增的工具。 */
  added: McpToolDescriptor[];
  /** 上一轮有、这一轮没有的工具（按名字）。 */
  removed: McpToolDescriptor[];
  /** 名字相同但结构变了的工具（值是新一轮的 descriptor，需 unregister+register）。 */
  changed: McpToolDescriptor[];
};

/** 浅结构比较两个 descriptor 的投影相关字段是否一致。 */
function isSameTool(a: McpToolDescriptor, b: McpToolDescriptor): boolean {
  return (
    a.name === b.name &&
    a.description === b.description &&
    a.alwaysLoad === b.alwaysLoad &&
    a.searchHint === b.searchHint &&
    JSON.stringify(a.inputSchema ?? {}) === JSON.stringify(b.inputSchema ?? {}) &&
    JSON.stringify(a.annotations ?? null) === JSON.stringify(b.annotations ?? null)
  );
}

/**
 * 计算上一轮与新一轮 tool 列表的差异。
 *
 * @param previous 变更前的工具列表（当前已投影到 registry 的）
 * @param next 重新 list 得到的工具列表
 */
export function diffToolLists(
  previous: McpToolDescriptor[],
  next: McpToolDescriptor[],
): ToolDiff {
  const prevByName = new Map(previous.map((t) => [t.name, t]));
  const nextByName = new Map(next.map((t) => [t.name, t]));

  const added: McpToolDescriptor[] = [];
  const removed: McpToolDescriptor[] = [];
  const changed: McpToolDescriptor[] = [];

  for (const [name, nextTool] of nextByName) {
    const prevTool = prevByName.get(name);
    if (!prevTool) {
      added.push(nextTool);
    } else if (!isSameTool(prevTool, nextTool)) {
      changed.push(nextTool);
    }
  }

  for (const [name, prevTool] of prevByName) {
    if (!nextByName.has(name)) removed.push(prevTool);
  }

  return { added, removed, changed };
}

/** diff 是否为空（没有任何改动）。用于跳过无意义的 registry 刷新和事件。 */
export function isToolDiffEmpty(diff: ToolDiff): boolean {
  return diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0;
}

/**
 * VSCode 扩展的 UI 设置（外观偏好）。
 *
 * 存在 VSCode 的 globalState 里，和模型配置（warpcode.jsonc / auth.json）分开。
 * 这些是纯 UI 偏好，不影响 runtime 行为。
 */

import * as vscode from "vscode";

export type UiSettings = {
  /** 聊天区域字体大小（px） */
  chatFontSize: number;
  /** 输入框字体大小（px） */
  inputFontSize: number;
  /** 消息最大宽度（百分比，0-100） */
  messageWidthPercent: number;
  /** 是否显示消息时间戳 */
  showTimestamps: boolean;
  /** 紧凑模式（更小的间距） */
  compactMode: boolean;
  /**
   * v1.2.1：是否在输入框上方显示"当前活动编辑器"指示器。
   * 让用户清楚地知道 agent 知道自己在看哪个文件（不只是"魔法"调用）。
   * 默认开——UX 改进是 v1.2.1 一部分，不是 opt-in 功能。
   */
  showActiveEditorIndicator: boolean;
};

export const DEFAULT_UI_SETTINGS: UiSettings = {
  chatFontSize: 13,
  inputFontSize: 13,
  messageWidthPercent: 100,
  showTimestamps: false,
  compactMode: false,
  showActiveEditorIndicator: true,
};

const STORAGE_KEY = "warpcode.uiSettings";

/**
 * 从 globalState 读取 UI 设置，缺失字段用默认值填充。
 */
export function readUiSettings(context: vscode.ExtensionContext): UiSettings {
  const stored = context.globalState.get<Partial<UiSettings>>(STORAGE_KEY, {});
  return {
    ...DEFAULT_UI_SETTINGS,
    ...stored,
  };
}

/**
 * 保存 UI 设置到 globalState（增量更新，只传修改的字段）。
 */
export async function writeUiSettings(
  context: vscode.ExtensionContext,
  updates: Partial<UiSettings>,
): Promise<void> {
  const current = readUiSettings(context);
  const next = { ...current, ...updates };
  await context.globalState.update(STORAGE_KEY, next);
}

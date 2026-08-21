/**
 * 通用 tab（v1.1.1 新增）：VSCode 本机外观设置。
 *
 * 与其他 tab 不同，这里的设置存进 VSCode globalState（不进 warpcode.jsonc、不进 git、
 * 不跨设备同步），且经 CSS 变量即时生效——不重建 runtime，没有"下次消息重启"提示。
 * 宿主早有 save_ui_settings 消息（写 globalState 后回 ui_settings_data），直接复用。
 */
import { h } from "preact";
import type { UiSettingsPayload } from "../../runtime-host.js";
import { vscode as getApi } from "../../lib/vscode.js";

const api = getApi();

export function GeneralTab({ settings }: { settings: UiSettingsPayload }) {
  // 增量保存：只把变化的字段发回宿主；宿主合并后回发 ui_settings_data 驱动 CSS 变量。
  const patch = (partial: Partial<UiSettingsPayload>) => {
    api.postMessage({ type: "save_ui_settings", settings: partial });
  };

  const numberRow = (
    label: string,
    key: keyof UiSettingsPayload,
    min: number,
    max: number,
    step = 1,
    hint?: string,
  ) =>
    h("label", { class: "general-row", key }, [
      h("span", { class: "general-label" }, [
        label,
        hint ? h("span", { class: "general-hint" }, hint) : null,
      ]),
      h("input", {
        type: "number",
        class: "general-number",
        min, max, step,
        value: settings[key] as number,
        onInput: (e: Event) => {
          const v = Number((e.target as HTMLInputElement).value);
          if (Number.isFinite(v)) patch({ [key]: v } as Partial<UiSettingsPayload>);
        },
      }),
    ]);

  const checkboxRow = (label: string, key: keyof UiSettingsPayload, hint?: string) =>
    h("label", { class: "general-row general-row-checkbox", key }, [
      h("input", {
        type: "checkbox",
        checked: settings[key] as boolean,
        onChange: (e: Event) =>
          patch({ [key]: (e.target as HTMLInputElement).checked } as Partial<UiSettingsPayload>),
      }),
      h("span", { class: "general-label" }, [
        label,
        hint ? h("span", { class: "general-hint" }, hint) : null,
      ]),
    ]);

  return h("div", { class: "settings-body" }, [
    h("p", { class: "setting-note" },
      "外观设置保存在本机 VSCode 数据区（globalState），不写入项目配置、不进 git，更改即时生效。"),

    h("section", { class: "settings-card" }, [
      h("h3", null, "字体与版式"),
      numberRow("对话字体大小 (px)", "chatFontSize", 10, 28),
      numberRow("输入框字体大小 (px)", "inputFontSize", 10, 28),
      numberRow("消息内容宽度 (%)", "messageWidthPercent", 40, 100),
    ]),

    h("section", { class: "settings-card" }, [
      h("h3", null, "密度与时间戳"),
      checkboxRow("紧凑模式（缩小行距与内边距）", "compactMode"),
      checkboxRow("显示消息时间戳", "showTimestamps"),
    ]),

    h("section", { class: "settings-card" }, [
      h("h3", null, "上下文可见性"),
      checkboxRow(
        "在输入框上方显示当前活动编辑器",
        "showActiveEditorIndicator",
        "agent 知道你在看哪个文件时，在这个位置显示文件名+行号。关闭后 UI 不再显示，但 agent 仍能感知（注入到 <workspace_activity> 段不受影响）。",
      ),
    ]),
  ]);
}

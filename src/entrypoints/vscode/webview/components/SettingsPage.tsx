/**
 * 独立设置页：点击齿轮按钮进入。
 *
 * 分两组：
 *   - Model：模型配置（model / baseUrl / apiKey / provider，存 ~/.warpcode/.env）
 *   - Appearance：外观设置（字号、宽度、时间戳、紧凑模式，存 VSCode globalState）
 *
 * 每组独立加载、独立保存。
 */

import { h, type ComponentChildren } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import { vscode as getApi } from "../lib/vscode.js";
import type { HostToWebviewMessage } from "../runtime-host.js";

const api = getApi();

type Props = {
  onBack: () => void;
};

type ConfigData = {
  model: string;
  baseUrl: string;
  apiKey: string;
  provider: string;
  configPath: string;
};

type UiSettingsData = {
  chatFontSize: number;
  inputFontSize: number;
  messageWidthPercent: number;
  showTimestamps: boolean;
  compactMode: boolean;
};

export function SettingsPage({ onBack }: Props) {
  // ── Model 设置 ──
  const [model, setModel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [provider, setProvider] = useState("openai-compatible");
  const [configPath, setConfigPath] = useState("");
  const [modelError, setModelError] = useState("");
  const [modelSaved, setModelSaved] = useState(false);
  const [modelLoading, setModelLoading] = useState(true);

  // ── Appearance 设置 ──
  const [chatFontSize, setChatFontSize] = useState(13);
  const [inputFontSize, setInputFontSize] = useState(13);
  const [messageWidthPercent, setMessageWidthPercent] = useState(100);
  const [showTimestamps, setShowTimestamps] = useState(false);
  const [compactMode, setCompactMode] = useState(false);
  const [uiSaved, setUiSaved] = useState(false);
  const [uiLoading, setUiLoading] = useState(true);

  // 统一监听消息
  useEffect(() => {
    const handler = (event: MessageEvent<HostToWebviewMessage>) => {
      const msg = event.data;
      if (msg.type === "config_data") {
        setModel(msg.model ?? "");
        setBaseUrl(msg.baseUrl ?? "");
        setApiKey(msg.apiKey ?? "");
        setProvider(msg.provider ?? "openai-compatible");
        setConfigPath(msg.configPath ?? "");
        setModelLoading(false);
      } else if (msg.type === "config_saved") {
        setModelSaved(true);
        setModelError("");
        const t = setTimeout(() => setModelSaved(false), 2000);
        return () => clearTimeout(t);
      } else if (msg.type === "ui_settings_data") {
        setChatFontSize(msg.settings.chatFontSize);
        setInputFontSize(msg.settings.inputFontSize);
        setMessageWidthPercent(msg.settings.messageWidthPercent);
        setShowTimestamps(msg.settings.showTimestamps);
        setCompactMode(msg.settings.compactMode);
        setUiLoading(false);
        // 保存后也会回发 ui_settings_data，同时触发 saved 提示
        setUiSaved(true);
        const t = setTimeout(() => setUiSaved(false), 2000);
        return () => clearTimeout(t);
      }
    };
    window.addEventListener("message", handler);
    api.postMessage({ type: "get_config" });
    api.postMessage({ type: "get_ui_settings" });
    return () => window.removeEventListener("message", handler);
  }, []);

  // ── 保存 Model ──
  const handleSaveModel = useCallback(() => {
    if (!model.trim() || !baseUrl.trim() || !apiKey.trim()) {
      setModelError("Model, Base URL, and API key are required.");
      setModelSaved(false);
      return;
    }
    setModelError("");
    api.postMessage({
      type: "save_config",
      model: model.trim(),
      baseUrl: baseUrl.trim(),
      apiKey: apiKey.trim(),
      provider: provider.trim(),
    });
  }, [model, baseUrl, apiKey, provider]);

  // ── 保存 Appearance ──
  const handleSaveUi = useCallback(() => {
    api.postMessage({
      type: "save_ui_settings",
      settings: {
        chatFontSize,
        inputFontSize,
        messageWidthPercent,
        showTimestamps,
        compactMode,
      },
    });
  }, [chatFontSize, inputFontSize, messageWidthPercent, showTimestamps, compactMode]);

  return h("div", { class: "settings-page" }, [
    // 顶部：返回 + 标题
    h("div", { key: "head", class: "settings-header" }, [
      h("button", {
        key: "back",
        class: "secondary icon-btn",
        onClick: onBack,
        title: "Back to chat",
      }, "←"),
      h("div", { key: "title", style: "font-weight:600;font-size:13px" }, "Settings"),
      h("div", { key: "spacer", style: "width:32px" }),
    ]),

    h("div", { key: "body", class: "settings-body" }, [
      // ─── Model 分组 ───
      h(SettingSection, {
        key: "sec-model",
        title: "Model",
        loading: modelLoading,
        saved: modelSaved,
        onSave: handleSaveModel,
        saveLabel: "Save",
      }, [
        h("label", { key: "l-provider", class: "setting-label" }, "Provider"),
        h("select", {
          key: "provider",
          value: provider,
          onChange: (e: Event) => setProvider((e.target as HTMLSelectElement).value),
          class: "setting-input",
        }, [
          h("option", { key: "o", value: "openai-compatible" }, "OpenAI-compatible"),
        ]),

        h("label", { key: "l-model", class: "setting-label" }, "Model"),
        h("input", {
          key: "model",
          placeholder: "e.g. deepseek-chat",
          value: model,
          onInput: (e: Event) => setModel((e.target as HTMLInputElement).value),
          class: "setting-input",
        }),

        h("label", { key: "l-base", class: "setting-label" }, "Base URL"),
        h("input", {
          key: "base",
          placeholder: "e.g. https://api.deepseek.com/v1",
          value: baseUrl,
          onInput: (e: Event) => setBaseUrl((e.target as HTMLInputElement).value),
          class: "setting-input",
        }),

        h("label", { key: "l-key", class: "setting-label" }, "API Key"),
        h("input", {
          key: "key",
          type: "password",
          placeholder: "sk-...",
          value: apiKey,
          onInput: (e: Event) => setApiKey((e.target as HTMLInputElement).value),
          onKeyDown: (e: KeyboardEvent) => { if (e.key === "Enter") handleSaveModel(); },
          class: "setting-input",
        }),

        modelError
          ? h("p", { key: "err", class: "setting-error" }, modelError)
          : null,

        configPath
          ? h("p", { key: "path", class: "setting-note" }, [
              "配置文件：",
              h("code", { key: "code", class: "code-inline" }, configPath),
            ])
          : null,

        h("p", { key: "hint", class: "setting-note" },
          "配置将在下一条消息时生效。"),
      ]),

      // ─── Appearance 分组 ───
      h(SettingSection, {
        key: "sec-appearance",
        title: "Appearance",
        loading: uiLoading,
        saved: uiSaved,
        onSave: handleSaveUi,
        saveLabel: "Apply",
      }, [
        h(SliderSetting, {
          key: "chat-font",
          label: "Chat font size",
          value: chatFontSize,
          min: 10,
          max: 22,
          unit: "px",
          onChange: setChatFontSize,
        }),

        h(SliderSetting, {
          key: "input-font",
          label: "Input font size",
          value: inputFontSize,
          min: 10,
          max: 22,
          unit: "px",
          onChange: setInputFontSize,
        }),

        h(SliderSetting, {
          key: "msg-width",
          label: "Message width",
          value: messageWidthPercent,
          min: 50,
          max: 100,
          unit: "%",
          onChange: setMessageWidthPercent,
        }),

        h(CheckboxSetting, {
          key: "timestamps",
          label: "Show timestamps",
          checked: showTimestamps,
          onChange: setShowTimestamps,
        }),

        h(CheckboxSetting, {
          key: "compact",
          label: "Compact mode",
          checked: compactMode,
          onChange: setCompactMode,
        }),
      ]),
    ]),
  ]);
}

// ─── 分组组件 ────────────────────────────────────────

type SectionProps = {
  title: string;
  loading: boolean;
  saved: boolean;
  onSave: () => void;
  saveLabel: string;
  children?: ComponentChildren;
};

function SettingSection({ title, loading, saved, onSave, saveLabel, children }: SectionProps) {
  return h("div", { class: "setting-section" }, [
    h("div", { key: "head", class: "setting-section-head" }, [
      h("div", { key: "t", style: "font-weight:600;font-size:12px" }, title),
      h("div", { key: "actions", style: "display:flex;gap:8px;align-items:center" }, [
        saved
          ? h("span", { key: "ok", class: "setting-saved" }, "✓ Saved")
          : null,
        h("button", { key: "save", onClick: onSave, disabled: loading }, saveLabel),
      ]),
    ]),
    h("div", {
      key: "body",
      class: "setting-section-body",
      style: loading ? "opacity:0.5;pointer-events:none" : "",
    }, children),
  ]);
}

// ─── 滑块 + 数字输入 组件 ───────────────────────────

type SliderProps = {
  label: string;
  value: number;
  min: number;
  max: number;
  unit: string;
  onChange: (v: number) => void;
};

function SliderSetting({ label, value, min, max, unit, onChange }: SliderProps) {
  return h("div", { class: "setting-row" }, [
    h("label", { class: "setting-label" }, label),
    h("div", { class: "setting-slider-row" }, [
      h("input", {
        key: "num",
        type: "number",
        value: String(value),
        min,
        max,
        class: "setting-number",
        onInput: (e: Event) => {
          const v = Number((e.target as HTMLInputElement).value);
          if (!Number.isNaN(v)) onChange(Math.min(max, Math.max(min, v)));
        },
      }),
      h("span", { class: "setting-unit" }, unit),
      h("input", {
        key: "slider",
        type: "range",
        min,
        max,
        value: String(value),
        class: "setting-slider",
        onInput: (e: Event) => {
          onChange(Number((e.target as HTMLInputElement).value));
        },
      }),
    ]),
  ]);
}

// ─── 开关组件 ────────────────────────────────────────

type CheckboxProps = {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
};

function CheckboxSetting({ label, checked, onChange }: CheckboxProps) {
  return h("label", { class: "setting-row setting-checkbox" }, [
    h("input", {
      type: "checkbox",
      checked,
      onChange: (e: Event) => onChange((e.target as HTMLInputElement).checked),
    }),
    h("span", { class: "setting-label" }, label),
  ]);
}

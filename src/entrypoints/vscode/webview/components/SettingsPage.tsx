/**
 * 独立设置页：点击齿轮按钮进入。
 *
 * 加载时通过 get_config 消息拉取当前配置回填；
 * 保存后显示成功提示，不自动跳回聊天。
 */

import { h } from "preact";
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
};

export function SettingsPage({ onBack }: Props) {
  const [model, setModel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [provider, setProvider] = useState("openai-compatible");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [loading, setLoading] = useState(true);
  const [configPath, setConfigPath] = useState("");

  // 页面加载时拉取当前配置
  useEffect(() => {
    const handler = (event: MessageEvent<HostToWebviewMessage>) => {
      const msg = event.data;
      if (msg.type === "config_data") {
        setModel(msg.model ?? "");
        setBaseUrl(msg.baseUrl ?? "");
        setApiKey(msg.apiKey ?? "");
        setProvider(msg.provider ?? "openai-compatible");
        setConfigPath(msg.configPath ?? "");
        setLoading(false);
      } else if (msg.type === "config_saved") {
        setSaved(true);
        setError("");
        // 2 秒后隐藏成功提示
        const t = setTimeout(() => setSaved(false), 2000);
        return () => clearTimeout(t);
      }
    };
    window.addEventListener("message", handler);
    api.postMessage({ type: "get_config" });
    return () => window.removeEventListener("message", handler);
  }, []);

  const handleSave = useCallback(() => {
    if (!model.trim() || !baseUrl.trim() || !apiKey.trim()) {
      setError("Model, Base URL, and API key are required.");
      setSaved(false);
      return;
    }
    setError("");
    api.postMessage({
      type: "save_config",
      model: model.trim(),
      baseUrl: baseUrl.trim(),
      apiKey: apiKey.trim(),
      provider: provider.trim(),
    });
  }, [model, baseUrl, apiKey, provider]);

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
      h("div", { key: "spacer", style: "width:32px" }), // 占位，保持标题居中感
    ]),

    h("div", { key: "body", class: "settings-body" }, [
      loading
        ? h("p", { style: "opacity:0.7;font-size:12px" }, "Loading...")
        : null,

      !loading ? h("div", { key: "form", style: "display:flex;flex-direction:column;gap:8px" }, [
        h("label", { key: "l-provider", style: "font-size:12px;opacity:0.8" }, "Provider"),
        h("select", {
          key: "provider",
          value: provider,
          onChange: (e: Event) => setProvider((e.target as HTMLSelectElement).value),
          style: "width:100%;background:var(--input-bg);color:var(--input-fg);border:1px solid var(--input-border);padding:5px 8px;border-radius:3px;font-size:12px",
        }, [
          h("option", { key: "o", value: "openai-compatible" }, "OpenAI-compatible"),
        ]),

        h("label", { key: "l-model", style: "font-size:12px;opacity:0.8;margin-top:4px" }, "Model"),
        h("input", {
          key: "model",
          placeholder: "e.g. deepseek-chat",
          value: model,
          onInput: (e: Event) => setModel((e.target as HTMLInputElement).value),
        }),

        h("label", { key: "l-base", style: "font-size:12px;opacity:0.8" }, "Base URL"),
        h("input", {
          key: "base",
          placeholder: "e.g. https://api.deepseek.com/v1",
          value: baseUrl,
          onInput: (e: Event) => setBaseUrl((e.target as HTMLInputElement).value),
        }),

        h("label", { key: "l-key", style: "font-size:12px;opacity:0.8" }, "API Key"),
        h("input", {
          key: "key",
          type: "password",
          placeholder: "sk-...",
          value: apiKey,
          onInput: (e: Event) => setApiKey((e.target as HTMLInputElement).value),
          onKeyDown: (e: KeyboardEvent) => { if (e.key === "Enter") handleSave(); },
        }),

        h("div", { key: "actions", style: "display:flex;gap:8px;align-items:center;margin-top:4px" }, [
          h("button", { key: "save", onClick: handleSave }, "Save"),
          saved ? h("span", { key: "ok", style: "color:var(--vscode-charts-green, #4ec9b0);font-size:12px" }, "✓ Saved") : null,
        ]),

        error
          ? h("p", { key: "err", style: "color:var(--error);margin:0;font-size:12px" }, error)
          : null,

        h("p", {
          key: "note",
          style: "margin:12px 0 0;font-size:11px;opacity:0.6;line-height:1.5;word-break:break-all",
        }, [
          "配置将在下一条消息时生效。",
          configPath
            ? h("div", { key: "path", style: "margin-top:4px" }, [
                "配置文件：",
                h("code", { key: "code", style: "font-family:var(--vscode-editor-font-family);background:var(--tool-bg);padding:1px 4px;border-radius:2px" }, configPath),
              ])
            : null,
        ]),
      ]) : null,
    ]),
  ]);
}

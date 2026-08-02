/**
 * First-run configuration form shown when no API key/model/baseUrl are set.
 */

import { h } from "preact";
import { useState } from "preact/hooks";
import type { WebviewToHostMessage } from "../runtime-host.js";

declare function acquireVsCodeApi(): {
  postMessage(msg: WebviewToHostMessage): void;
};

const vscode = acquireVsCodeApi();

export function SetupForm({ initialError }: { initialError?: string | null }) {
  const [model, setModel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState(initialError ?? "");

  const save = () => {
    if (!model.trim() || !baseUrl.trim() || !apiKey.trim()) {
      setError("All fields are required.");
      return;
    }
    vscode.postMessage({
      type: "save_config",
      model: model.trim(),
      baseUrl: baseUrl.trim(),
      apiKey: apiKey.trim(),
    });
  };

  return h("div", { class: "setup" }, [
    h("h2", { key: "h", style: "margin:0 0 8px;font-size:13px;" }, "Configure Warpcode"),
    h("p", { key: "p", style: "margin:0 0 10px;font-size:12px;opacity:0.8" },
      "Provide an OpenAI-compatible model endpoint. Values are stored in VSCode's encrypted SecretStorage."),
    h("input", {
      key: "model",
      placeholder: "Model (e.g. deepseek-chat)",
      value: model,
      onInput: (e: Event) => setModel((e.target as HTMLInputElement).value),
    }),
    h("input", {
      key: "base",
      placeholder: "Base URL (e.g. https://api.deepseek.com/v1)",
      value: baseUrl,
      onInput: (e: Event) => setBaseUrl((e.target as HTMLInputElement).value),
    }),
    h("input", {
      key: "key",
      type: "password",
      placeholder: "API key",
      value: apiKey,
      onInput: (e: Event) => setApiKey((e.target as HTMLInputElement).value),
      onKeyDown: (e: KeyboardEvent) => { if (e.key === "Enter") save(); },
    }),
    h("button", { key: "btn", onClick: save }, "Save and start"),
    error ? h("p", { key: "err", style: "color:var(--error);margin-top:8px;font-size:12px" }, error) : null,
  ]);
}

/**
 * 设置页子 tab 共享的类型与配置订阅 hook（v1.1.1 配置页统一）。
 *
 * 设置页改为左导航 + 右内容后，Providers / Credentials / 功能 / 配置文件 等多个 tab
 * 都要消费同一份配置快照。为避免每个 tab 各发一次 get_config_state / 各订一次消息，
 * 由 SettingsPage 壳订阅一次后经 props 下发；useConfigState 保留给需要独立刷新/保存态
 * 的 tab 使用（订阅是幂等的，壳与 tab 同时订阅也只是多收一条广播）。
 */
import { h } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import { vscode as getApi } from "../../lib/vscode.js";
import type { HostToWebviewMessage } from "../../runtime-host.js";
import type { PermissionMode } from "../../../../../runtime/types.js";

const api = getApi();

/** 配置作用域徽标的三种来源（与内核 ConfigScope 同形）。 */
export type Scope = "builtin" | "user" | "project";

export type ProviderRow = {
  id: string;
  name: string;
  baseURL: string;
  hasCredential: boolean;
  builtin: boolean;
  /** provider 定义所在层：catalog 内置未覆盖=builtin；全局 jsonc=user；项目 jsonc=project。 */
  scope: Scope;
  keyless: boolean;
  /** 只存了 key、未在 catalog/jsonc 定义的孤儿凭证；仅 Credentials tab 展示。 */
  orphan: boolean;
};

export type FeaturesState = {
  memory: boolean;
  todo: boolean;
  hooks: boolean;
  projectInstructions: boolean;
  webSearch: boolean;
  lsp: boolean;
  /** v1.2 项目导航三开关。 */
  projectIndex: boolean;
  projectOverview: boolean;
  lspDiagnostics: boolean;
  /** v1.2.2 跨项目 reference 挂载（local + git）。默认 false（实验性）。 */
  references: boolean;
};

export type ConfigState = {
  model: string;
  configured: boolean;
  providers: ProviderRow[];
  features: FeaturesState;
  permissionMode: PermissionMode;
  projectConfigPath: string;
  globalConfigPath: string;
};

export type ValidationError = { path: string; message: string };

export const EMPTY_STATE: ConfigState = {
  model: "",
  configured: false,
  providers: [],
  features: {
    memory: true, todo: true, hooks: true, projectInstructions: true, webSearch: false, lsp: true,
    projectIndex: true, projectOverview: true, lspDiagnostics: true,
    references: false,
  },
  permissionMode: "default",
  projectConfigPath: "",
  globalConfigPath: "",
};

/** 订阅 config_state/config_saved/config_error。返回 state、保存成功态、错误与刷新函数。 */
export function useConfigState() {
  const [state, setState] = useState<ConfigState>(EMPTY_STATE);
  const [saved, setSaved] = useState(false);
  // error = 本 tab 发起的写操作真正失败了（保存 key/写 jsonc 等）；红色、醒目。
  const [error, setError] = useState("");
  // configError = loadConfig 失败（如 model 指向未定义 provider）。这是配置"状态"问题，
  // 不是本 tab 操作失败；各 tab 自行决定如何展示。
  const [configError, setConfigError] = useState("");

  const refresh = useCallback(() => {
    api.postMessage({ type: "get_config_state" });
  }, []);

  useEffect(() => {
    const handler = (event: MessageEvent<HostToWebviewMessage>) => {
      const msg = event.data;
      if (msg.type === "config_state") {
        setState({
          model: msg.model,
          configured: msg.configured,
          providers: msg.providers,
          features: msg.features,
          permissionMode: msg.permissionMode,
          projectConfigPath: msg.projectConfigPath,
          globalConfigPath: msg.globalConfigPath,
        });
        setConfigError(msg.configError ?? "");
      } else if (msg.type === "config_saved") {
        setSaved(true);
        setError("");
        const t = setTimeout(() => setSaved(false), 1800);
        refresh();
        return () => clearTimeout(t);
      } else if (msg.type === "config_error") {
        setError(msg.message);
      }
    };
    window.addEventListener("message", handler);
    refresh();
    return () => window.removeEventListener("message", handler);
  }, [refresh]);

  return { state, saved, error, setError, configError, refresh };
}

/** 来源徽标：builtin/user/project 三种，orphan 单独显示警示徽标。
 *  builtin provider 被某层 jsonc 覆盖时显示 "user override"/"project override"，
 *  让用户一眼看出"这是内置厂商，但端点被本层改写了"。 */
export function ScopeBadge({ row }: { row: { scope: Scope; builtin: boolean; orphan: boolean } }) {
  if (row.orphan) return h("span", { class: "badge warn" }, "no provider");
  if (row.scope === "builtin") return h("span", { class: "badge subtle" }, "builtin");
  if (row.builtin) {
    return h("span", { class: row.scope === "user" ? "badge scope-user" : "badge scope-project" },
      row.scope === "user" ? "user override" : "project override");
  }
  if (row.scope === "user") return h("span", { class: "badge scope-user" }, "user");
  return h("span", { class: "badge scope-project" }, "project");
}

/** 保存成功 / 操作失败的统一提示条。 */
export function SaveNotes({ saved, error }: { saved: boolean; error: string }) {
  return h("div", { class: "save-notes" }, [
    saved ? h("p", { key: "saved", class: "setting-saved" }, "✓ Saved — restarts on next message") : null,
    error ? h("p", { key: "err", class: "setting-error" }, error) : null,
  ]);
}

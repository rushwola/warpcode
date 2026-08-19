/**
 * Providers tab（v1.1.1 配置页统一）。
 *
 * 从原 SettingsPage 的 Project config tab 拆出：provider 注册表增删改 + 默认模型。
 * 与旧版的区别：
 *   - 列表是 catalog → user → project 的合并视图，每行用 ScopeBadge 标明来源层
 *     （builtin / user / project / * override）；
 *   - 新增 provider 时可选择写入 project（可提交、全队共享）还是 user（~/.warpcode，
 *     跨项目个人）层；编辑/删除跟随该行来源层，不跨层误删；
 *   - 默认模型也可选择写入哪一层（就近覆盖）。
 *
 * 密钥不在这里管理——见 CredentialsTab。
 */
import { h } from "preact";
import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import { vscode as getApi } from "../../lib/vscode.js";
import {
  SaveNotes, ScopeBadge,
  useConfigState,
  type ProviderRow,
} from "./shared.js";

const api = getApi();

export function ProvidersTab({ onOpenCredentials }: { onOpenCredentials: () => void }) {
  const { state, saved, error, setError, configError } = useConfigState();

  const [model, setModel] = useState("");
  // 默认模型写入层：project（就近覆盖）或 user（全局默认）。
  const [modelScope, setModelScope] = useState<"project" | "global">("project");
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  // 新增/编辑写入的目标层。编辑内置 provider 时可选，编辑自定义 provider 时锁定其来源层。
  const [formScope, setFormScope] = useState<"project" | "global">("project");
  const [newId, setNewId] = useState("");
  const [newName, setNewName] = useState("");
  const [newBaseUrl, setNewBaseUrl] = useState("");
  const [formError, setFormError] = useState("");

  useEffect(() => {
    setModel(state.model);
  }, [state.model]);

  const providerIds = useMemo(
    () => state.providers.filter((p) => !p.orphan).map((p) => p.id),
    [state.providers],
  );

  const saveModelField = () => {
    const trimmed = model.trim();
    if (trimmed && !trimmed.includes("/")) {
      setError('Model must be in "provider/model" form (e.g. "openai/gpt-4o").');
      return;
    }
    setError("");
    api.postMessage({ type: "update_config_field", scope: modelScope, path: ["model"], value: trimmed || undefined });
  };

  const submitProvider = () => {
    const id = (editingId ?? newId).trim().toLowerCase();
    const baseUrl = newBaseUrl.trim();
    if (!editingId) {
      if (!id) { setFormError("Provider id is required."); return; }
      if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
        setFormError("Provider id may only contain lowercase letters, numbers, and hyphens (e.g. my-gateway).");
        return;
      }
      // 孤儿凭证（只存了 key）不算重复——用户正是来"领养"它、补上定义的。
      if (state.providers.some((p) => p.id === id && !p.orphan)) {
        setFormError(`Provider "${id}" already exists.`);
        return;
      }
    }
    if (!baseUrl) { setFormError("Base URL is required for a custom provider."); return; }
    setFormError("");
    const block: Record<string, unknown> = { api: "openai-compatible", baseURL: baseUrl };
    if (newName.trim()) block.name = newName.trim();
    api.postMessage({ type: "update_config_field", scope: formScope, path: ["providers", id], value: block });
    resetProviderForm();
  };

  const resetProviderForm = () => {
    setAdding(false); setEditingId(null);
    setNewId(""); setNewName(""); setNewBaseUrl(""); setFormError("");
    setFormScope("project");
  };

  const startEdit = useCallback((p: ProviderRow) => {
    setEditingId(p.id);
    setNewId(p.id);
    setNewName(p.builtin ? "" : p.name);
    setNewBaseUrl(p.baseURL);
    setAdding(true);
    setFormError("");
    // 内置 provider 被覆盖时，编辑默认写回它当前所在层；自定义 provider 锁定其来源层。
    setFormScope(p.scope === "user" ? "global" : "project");
  }, []);

  const deleteProvider = (p: ProviderRow) => {
    // 删除只在该 provider 定义所在层生效（不跨层误删）。
    const scope = p.scope === "user" ? "global" : "project";
    api.postMessage({ type: "update_config_field", scope, path: ["providers", p.id], value: undefined });
  };

  const renderProviderForm = () => h("div", { class: "add-provider" }, [
    h("label", { class: "setting-label" }, "Provider id (lowercase, e.g. my-gateway)"),
    h("input", {
      type: "text", class: "add-input",
      placeholder: "my-gateway", value: newId, disabled: Boolean(editingId),
      onInput: (e: Event) => setNewId((e.target as HTMLInputElement).value),
    }),
    h("label", { class: "setting-label" }, "API protocol"),
    h("input", { type: "text", class: "add-input readonly-input", value: "openai-compatible", readOnly: true }),
    h("label", { class: "setting-label" }, "Display name (optional)"),
    h("input", {
      type: "text", class: "add-input",
      placeholder: "My Gateway", value: newName,
      onInput: (e: Event) => setNewName((e.target as HTMLInputElement).value),
    }),
    h("label", { class: "setting-label" }, "Base URL (OpenAI-compatible endpoint)"),
    h("input", {
      type: "text", class: "add-input",
      placeholder: "https://llm.example.com/v1", value: newBaseUrl,
      onInput: (e: Event) => setNewBaseUrl((e.target as HTMLInputElement).value),
      onKeyDown: (e: KeyboardEvent) => { if (e.key === "Enter") submitProvider(); },
    }),
    // 写入层选择：新增可选 project/user；编辑自定义 provider 锁定其来源层（不能把定义"搬走"）。
    h(ScopeSelector, {
      value: formScope,
      disabled: Boolean(editingId) && !state.providers.find((p) => p.id === editingId)?.builtin,
      onChange: setFormScope,
    }),
    editingId
      ? h("p", { class: "setting-note" },
          "Editing a builtin provider overrides its default baseURL. API keys are managed in the Credentials tab.")
      : h("p", { class: "setting-note" },
          "All providers use the OpenAI-compatible protocol. Add the API key separately in the Credentials tab."),
    formError ? h("p", { class: "setting-error" }, formError) : null,
    h("div", { class: "add-actions" }, [
      h("button", { onClick: submitProvider }, editingId ? "Save changes" : "Add provider"),
      h("button", { class: "secondary", onClick: resetProviderForm }, "Cancel"),
    ]),
  ]);

  return h("div", { class: "settings-body" }, [
    h("p", { class: "setting-note" },
      "Providers and model selection live in warpcode.jsonc (safe to commit, no keys). The list merges built-in catalog, user (~/.warpcode) and project (.warpcode) layers."),

    h(SaveNotes, { saved, error }),
    configError
      ? h("div", { class: "config-error-banner" }, [h("strong", null, "Configuration error: "), configError])
      : null,

    h("label", { class: "setting-label section-label" }, "Providers"),
    ...state.providers.filter((p) => !p.orphan).map((p) =>
      h("div", { key: p.id, class: "provider-config-row" }, [
        h("div", { class: "provider-info" }, [
          h("div", { class: "provider-name" }, [
            `${p.name} `,
            h("code", { class: "code-inline" }, p.id),
            h(ScopeBadge, { row: p }),
          ]),
          h("div", { class: "provider-url" }, p.baseURL),
        ]),
        h("div", { class: "provider-actions" }, [
          h("button", { class: "secondary", onClick: () => startEdit(p) }, "Edit"),
          // 只有非 catalog 原生的自定义 provider 可整体删除；内置 provider 的覆盖通过
          // Edit 清空 baseURL 或在配置文件 tab 删除对应块来撤销。
          !p.builtin
            ? h("button", { class: "secondary", onClick: () => deleteProvider(p) }, "Remove")
            : null,
        ]),
      ]),
    ),

    adding ? renderProviderForm() : h("button", {
      class: "secondary add-provider-btn",
      onClick: () => {
        setAdding(true); setEditingId(null);
        setNewId(""); setNewName(""); setNewBaseUrl(""); setError(""); setFormError("");
        setFormScope("project");
      },
    }, "+ Add custom provider"),

    h("label", { class: "setting-label section-label" }, "Default model (provider/model)"),
    h("div", { class: "model-row" }, [
      h("input", {
        type: "text", list: "provider-list", placeholder: "e.g. openai/gpt-4o", value: model,
        onInput: (e: Event) => setModel((e.target as HTMLInputElement).value),
        onKeyDown: (e: KeyboardEvent) => { if (e.key === "Enter") saveModelField(); },
      }),
      h("select", {
        class: "scope-select",
        value: modelScope,
        onChange: (e: Event) => setModelScope((e.target as HTMLSelectElement).value as "project" | "global"),
      }, [
        h("option", { value: "project" }, "Project"),
        h("option", { value: "global" }, "User"),
      ]),
      h("button", { onClick: saveModelField }, "Save"),
    ]),
    h("datalist", { id: "provider-list" },
      providerIds.map((id) => h("option", { key: id, value: id + "/" })),
    ),
    h("p", { class: "setting-note" },
      'Use "provider/model" syntax. The model id may itself contain "/" (e.g. openrouter/openai/gpt-5).'),

    state.configured
      ? h("p", { class: "setting-note" }, "✓ Model and provider credential are ready.")
      : h("p", { class: "setting-note" }, [
          state.model ? "Model selected. " : "No model selected yet. ",
          "Add an API key in the ",
          h("button", { class: "link-btn", onClick: onOpenCredentials }, "Credentials tab"),
          " if you haven't already.",
        ]),

    h(MergeLegend, { projectPath: state.projectConfigPath, userPath: state.globalConfigPath }),
  ]);
}

/** project/user 两层写入范围的 radio 组（Add 表单用）。 */
function ScopeSelector({
  value, onChange, disabled,
}: {
  value: "project" | "global";
  onChange: (v: "project" | "global") => void;
  disabled?: boolean;
}) {
  const radio = (v: "project" | "global", label: string, hint: string) =>
    h("label", { class: `scope-option${value === v ? " selected" : ""}${disabled ? " is-disabled" : ""}` }, [
      h("input", {
        type: "radio", name: "provider-scope", checked: value === v, disabled,
        onChange: () => onChange(v),
      }),
      h("span", { class: "scope-option-label" }, label),
      h("span", { class: "scope-option-hint" }, hint),
    ]);
  return h("div", { class: "scope-selector" }, [
    radio("project", "Project", ".warpcode/warpcode.jsonc · 可提交，全队共享"),
    radio("global", "User", "~/.warpcode/warpcode.jsonc · 仅本机，跨项目"),
  ]);
}

/** 底部"合并自"层级提示。 */
function MergeLegend({ projectPath, userPath }: { projectPath: string; userPath: string }) {
  return h("div", { class: "merge-legend" }, [
    h("span", { class: "setting-note" }, "Merged from: catalog → user → project → env"),
    h("div", { class: "merge-legend-paths" }, [
      h("code", { class: "code-inline" }, userPath || "(no user config)"),
      h("span", null, " → "),
      h("code", { class: "code-inline" }, projectPath || "(no project config)"),
    ]),
  ]);
}

/**
 * 设置页（v0.21 重构）。
 *
 * 两个 tab 严格按配置分层职责划分：
 *   - Project config：可提交的 warpcode.jsonc —— provider 注册表（增删改）、默认模型选择、
 *     高级 JSONC 编辑。这是"团队/仓库共享配置"，不包含任何密钥。
 *   - Credentials：个人密钥 —— 列出所有 provider 的凭证状态，增删 auth.json 里的 api_key。
 *     provider 本身的定义来自 Project config/catalog，此 tab 只读展示，不能增删 provider。
 *
 * 分层依据：provider 定义进 git（队友 clone 后看到同一组端点），key 只在本机 auth.json（0600）。
 * "新增 provider"写 jsonc，因此属于 Project config tab，而不是 Credentials tab。
 *
 * 所有读写都经 postMessage → host → src/runtime/config.ts facade，webview 不直接碰文件系统。
 * 写配置只落盘、不热重载；host 在写操作后 disposeRuntime，下一条消息以新配置重建。
 */
import { h, type ComponentChildren } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { vscode as getApi } from "../lib/vscode.js";
import type { HostToWebviewMessage } from "../runtime-host.js";

const api = getApi();

type Props = {
  onBack: () => void;
};

type ProviderRow = {
  id: string;
  name: string;
  baseURL: string;
  hasCredential: boolean;
  builtin: boolean;
  keyless: boolean;
  /** 只存了 key、未在 catalog/jsonc 定义的孤儿凭证；仅 Credentials tab 展示。 */
  orphan: boolean;
};

type ConfigState = {
  model: string;
  configured: boolean;
  providers: ProviderRow[];
  features: { memory: boolean; todo: boolean; hooks: boolean; projectInstructions: boolean; webSearch: boolean };
  projectConfigPath: string;
  globalConfigPath: string;
};

type ValidationError = { path: string; message: string };

const EMPTY_STATE: ConfigState = {
  model: "",
  configured: false,
  providers: [],
  features: { memory: true, todo: true, hooks: true, projectInstructions: true, webSearch: false },
  projectConfigPath: "",
  globalConfigPath: "",
};

export function SettingsPage({ onBack }: Props) {
  // 默认打开 Project config：新用户最先要做的是选 provider/模型，再去 Credentials 填 key。
  const [tab, setTab] = useState<"config" | "credentials">("config");

  return h("div", { class: "settings-page" }, [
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
    h("div", { key: "tabs", class: "settings-tabs" }, [
      h(TabButton, { key: "t-cfg", active: tab === "config", onClick: () => setTab("config") }, "Project config"),
      h(TabButton, { key: "t-cred", active: tab === "credentials", onClick: () => setTab("credentials") }, "Credentials"),
    ]),
    tab === "config"
      ? h(ProjectConfigTab, { key: "cfg", onOpenCredentials: () => setTab("credentials") })
      : h(CredentialsTab, { key: "cred", onOpenConfig: () => setTab("config") }),
  ]);
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children?: ComponentChildren }) {
  return h("button", {
    class: active ? "tab active" : "tab secondary",
    onClick,
  }, children);
}

/** 订阅 config_state/config_saved/config_error 的公共逻辑。返回 state 与刷新函数。 */
function useConfigState() {
  const [state, setState] = useState<ConfigState>(EMPTY_STATE);
  const [saved, setSaved] = useState(false);
  // error = 本 tab 发起的写操作真正失败了（保存 key/写 jsonc 等）；红色、醒目。
  const [error, setError] = useState("");
  // configError = loadConfig 失败（如 model 指向未定义 provider）。这是配置"状态"问题，
  // 不是本 tab 操作失败；与凭证写入无关。各 tab 自行决定如何展示。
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

// ─── Project config tab（provider 注册表 + 模型选择；可提交，无密钥）────────

function ProjectConfigTab({ onOpenCredentials }: { onOpenCredentials: () => void }) {
  const { state, saved, error, setError, configError } = useConfigState();
  const [advanced, setAdvanced] = useState(false);
  const [model, setModel] = useState("");
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [newId, setNewId] = useState("");
  const [newName, setNewName] = useState("");
  const [newBaseUrl, setNewBaseUrl] = useState("");
  // 表单内联错误：显示在 Add/Edit 表单里，避免错误跑到页面顶部导致"点了没反应"的错觉。
  const [formError, setFormError] = useState("");
  const [rawText, setRawText] = useState("");
  const [rawPath, setRawPath] = useState("");
  // 高级模式编辑的层级：project（可提交）或 global/user（~/.warpcode，跨项目个人配置）。
  // 合并优先级 catalog → global → project → env，project 覆盖 global。
  const [rawScope, setRawScope] = useState<"project" | "global">("project");
  const [errors, setErrors] = useState<ValidationError[]>([]);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // config_state 到达时同步 model 输入框；同时拉项目级原文供高级编辑器使用。
  useEffect(() => {
    setModel(state.model);
  }, [state.model]);

  // 高级模式：按当前 rawScope 加载对应层级（project/global）的 jsonc 原文。
  // 切换层级或重入高级模式时重新拉取；只接受当前 scope 的回包，避免切换竞态。
  useEffect(() => {
    if (!advanced) return;
    const handler = (event: MessageEvent<HostToWebviewMessage>) => {
      const msg = event.data;
      if (msg.type === "raw_config" && msg.scope === rawScope) {
        setRawText(msg.text);
        setRawPath(msg.path);
      } else if (msg.type === "config_validation") {
        setErrors(msg.errors);
      }
    };
    window.addEventListener("message", handler);
    api.postMessage({ type: "read_raw_config", scope: rawScope });
    return () => window.removeEventListener("message", handler);
  }, [advanced, rawScope]);

  // 写操作成功（Save / Create from template）后 host 发 config_saved；重新读取当前层级原文，
  // 让"新建模板后编辑器立即显示内容"，而不是停留在空状态。
  useEffect(() => {
    if (!advanced) return;
    const handler = (event: MessageEvent<HostToWebviewMessage>) => {
      if (event.data.type === "config_saved") {
        setErrors([]);
        api.postMessage({ type: "read_raw_config", scope: rawScope });
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [advanced, rawScope]);

  // 高级模式实时校验（防抖 300ms）。
  useEffect(() => {
    if (!advanced) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      api.postMessage({ type: "validate_config", text: rawText });
    }, 300);
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current); };
  }, [rawText, advanced]);

  // model 前缀只能选真正定义过的 provider（有 baseURL）；孤儿凭证不能作为 model 前缀。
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
    api.postMessage({ type: "update_config_field", scope: "project", path: ["model"], value: trimmed || undefined });
  };

  // 新增/编辑自定义 provider：写 providers.<id> 块（不含 key）。id 仅新建时可填，
  // 编辑时不可改（id 是 model 引用和凭证关联的键）。builtin provider 不可删除。
  const submitProvider = () => {
    const id = (editingId ?? newId).trim().toLowerCase();
    const baseUrl = newBaseUrl.trim();
    if (!editingId) {
      if (!id) { setFormError("Provider id is required."); return; }
      if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
        setFormError("Provider id may only contain lowercase letters, numbers, and hyphens (e.g. my-gateway).");
        return;
      }
      // 只检查真正定义过的 provider（catalog/jsonc）；孤儿凭证（只存了 key）不算重复——
      // 用户正是来"领养"它、补上定义的，提交后那条 key 会自动对上这个 provider。
      if (state.providers.some((p) => p.id === id && !p.orphan)) {
        setFormError(`Provider "${id}" already exists.`);
        return;
      }
    }
    if (!baseUrl) { setFormError("Base URL is required for a custom provider."); return; }
    setFormError("");
    const block: Record<string, unknown> = { api: "openai-compatible", baseURL: baseUrl };
    if (newName.trim()) block.name = newName.trim();
    api.postMessage({ type: "update_config_field", scope: "project", path: ["providers", id], value: block });
    resetProviderForm();
  };

  const resetProviderForm = () => {
    setAdding(false); setEditingId(null);
    setNewId(""); setNewName(""); setNewBaseUrl(""); setFormError("");
  };

  const startEdit = (p: ProviderRow) => {
    setEditingId(p.id);
    setNewId(p.id);
    setNewName(p.builtin ? "" : p.name);
    setNewBaseUrl(p.baseURL);
    setAdding(true);
    setFormError("");
  };

  const deleteProvider = (id: string) => {
    // undefined value = 删除该字段（jsonc-parser modify 语义）。
    api.postMessage({ type: "update_config_field", scope: "project", path: ["providers", id], value: undefined });
  };

  const saveRaw = () => {
    if (errors.length > 0) { setError("Fix validation errors before saving."); return; }
    setError("");
    api.postMessage({ type: "write_raw_config", scope: rawScope, text: rawText });
  };

  const initTemplate = () => {
    api.postMessage({ type: "init_config", global: rawScope === "global", force: false });
  };

  // 切换 project/global 层级：清空编辑器内容与校验态，等对应 scope 的原文回包。
  const switchRawScope = (scope: "project" | "global") => {
    if (scope === rawScope) return;
    setRawScope(scope);
    setRawText("");
    setRawPath("");
    setErrors([]);
    setError("");
  };

  const renderProviderForm = () => h("div", { key: "add-form", class: "add-provider" }, [
    h("label", { key: "l-id", class: "setting-label" }, "Provider id (lowercase, e.g. my-gateway)"),
    h("input", {
      key: "id", type: "text", class: "add-input",
      placeholder: "my-gateway", value: newId, disabled: Boolean(editingId),
      onInput: (e: Event) => setNewId((e.target as HTMLInputElement).value),
    }),
    h("label", { key: "l-api", class: "setting-label" }, "API protocol"),
    // v0.21 只有 openai-compatible 一种适配器，未来加 anthropic 等再改成下拉。
    // 只读展示，让用户知道这个必填字段会写进 jsonc，而不是漏掉了。
    h("input", {
      key: "api", type: "text", class: "add-input readonly-input",
      value: "openai-compatible", readOnly: true,
    }),
    h("label", { key: "l-name", class: "setting-label" }, "Display name (optional)"),
    h("input", {
      key: "name", type: "text", class: "add-input",
      placeholder: "My Gateway", value: newName,
      onInput: (e: Event) => setNewName((e.target as HTMLInputElement).value),
    }),
    h("label", { key: "l-url", class: "setting-label" }, "Base URL (OpenAI-compatible endpoint)"),
    h("input", {
      key: "url", type: "text", class: "add-input",
      placeholder: "https://llm.example.com/v1", value: newBaseUrl,
      onInput: (e: Event) => setNewBaseUrl((e.target as HTMLInputElement).value),
      onKeyDown: (e: KeyboardEvent) => { if (e.key === "Enter") submitProvider(); },
    }),
    editingId
      ? h("p", { key: "edit-note", class: "setting-note" },
          "Editing a builtin provider overrides its default baseURL for this project. API keys are managed in the Credentials tab.")
      : h("p", { key: "add-note", class: "setting-note" },
          "All providers use the OpenAI-compatible protocol. Add the API key separately in the Credentials tab."),
    // 内联错误：直接显示在表单内，避免错误跑到页面顶部让人以为按钮没反应。
    formError ? h("p", { key: "form-err", class: "setting-error" }, formError) : null,
    h("div", { key: "actions", class: "add-actions" }, [
      h("button", { key: "save", onClick: submitProvider }, editingId ? "Save changes" : "Add provider"),
      h("button", { key: "cancel", class: "secondary", onClick: resetProviderForm }, "Cancel"),
    ]),
  ]);

  return h("div", { key: "body", class: "settings-body" }, [
    h("p", { key: "intro", class: "setting-note" },
      "Project config (.warpcode/warpcode.jsonc) is safe to commit — it defines providers and model selection, but never contains API keys."),

    saved ? h("p", { key: "saved", class: "setting-saved" }, "✓ Saved — restarts on next message") : null,
    error ? h("p", { key: "err", class: "setting-error" }, error) : null,
    // loadConfig 失败（model 指向未定义 provider 等）：在能修复它的 Project config tab 红色提示。
    configError
      ? h("div", { key: "config-err", class: "config-error-banner" }, [
          h("strong", { key: "t" }, "Configuration error: "),
          configError,
        ])
      : null,

    h("div", { key: "mode-toggle", class: "mode-toggle" }, [
      h("button", { key: "simple", class: advanced ? "secondary" : "", onClick: () => setAdvanced(false) }, "Simple"),
      h("button", { key: "adv", class: advanced ? "" : "secondary", onClick: () => setAdvanced(true) }, "Advanced (JSONC)"),
    ]),

    advanced
      ? [
          // 层级切换：project（<workspace>/.warpcode，可提交、全队共享）覆盖 global（~/.warpcode，
          // 跨项目个人配置）。两层都用同一个 schema，合并优先级 catalog → global → project → env。
          h("div", { key: "scope-toggle", class: "mode-toggle" }, [
            h("button", {
              key: "project", class: rawScope === "project" ? "" : "secondary",
              onClick: () => switchRawScope("project"),
            }, "Project"),
            h("button", {
              key: "global", class: rawScope === "global" ? "" : "secondary",
              onClick: () => switchRawScope("global"),
            }, "User (global)"),
          ]),
          rawScope === "global"
            ? h("p", { key: "global-hint", class: "setting-note" },
                "User config at ~/.warpcode/warpcode.jsonc applies to all projects and is not committed. Project config overrides it.")
            : null,
          h("label", { key: "l", class: "setting-label" }, `Editing ${rawPath || "warpcode.jsonc"}`),
          !rawText
            ? h("div", { key: "empty", class: "empty-config" }, [
                h("p", { key: "p" }, `No ${rawScope === "global" ? "user" : "project"} config file yet.`),
                h("button", { key: "init", onClick: initTemplate }, "Create from template"),
              ])
            : h("textarea", {
                key: "ta", class: "jsonc-editor", value: rawText, spellcheck: false,
                onInput: (e: Event) => setRawText((e.target as HTMLTextAreaElement).value),
              }),
          errors.length > 0
            ? h("ul", { key: "errs", class: "validation-errors" },
                errors.map((e) => h("li", { key: e.path || e.message }, `${e.path ? e.path + ": " : ""}${e.message}`)),
              )
            : null,
          h("button", { key: "save", onClick: saveRaw, disabled: errors.length > 0 || !rawText },
            `Save ${rawScope === "global" ? "user" : "project"} config`),
        ]
      : [
          // ── Providers 区 ──
          // 只列 catalog/jsonc 真正定义的 provider；孤儿凭证（只存了 key、未定义厂商）
          // 不属于配置，过滤掉——它们只在 Credentials tab 展示。
          h("label", { key: "lp", class: "setting-label section-label" }, "Providers"),
          ...state.providers.filter((p) => !p.orphan).map((p) => {
            const isBuiltin = p.builtin;
            return h("div", { key: p.id, class: "provider-config-row" }, [
              h("div", { key: "info", class: "provider-info" }, [
                h("div", { key: "name", class: "provider-name" }, [
                  `${p.name} `,
                  h("code", { key: "id", class: "code-inline" }, p.id),
                  isBuiltin ? h("span", { key: "b", class: "badge subtle" }, "builtin") : h("span", { key: "c", class: "badge subtle" }, "custom"),
                ]),
                h("div", { key: "url", class: "provider-url" }, p.baseURL),
              ]),
              h("div", { key: "actions", class: "provider-actions" }, [
                h("button", { key: "edit", class: "secondary", onClick: () => startEdit(p) }, "Edit"),
                // 只有自定义（非 catalog）provider 可删除；删除会同时让 model 引用失效，
                // schema 在下次保存时会报 "unknown provider"，提醒用户一并改 model。
                isBuiltin
                  ? null
                  : h("button", { key: "del", class: "secondary", onClick: () => deleteProvider(p.id) }, "Remove"),
              ]),
            ]);
          }),

          adding ? renderProviderForm() : h("button", {
            key: "add-toggle", class: "secondary add-provider-btn",
            onClick: () => { setAdding(true); setEditingId(null); setNewId(""); setNewName(""); setNewBaseUrl(""); setError(""); setFormError(""); },
          }, "+ Add custom provider"),

          // ── Model 区 ──
          h("label", { key: "lmodel", class: "setting-label section-label" }, "Default model (provider/model)"),
          h("div", { key: "model-row", class: "model-row" }, [
            h("input", {
              key: "model", type: "text", list: "provider-list", placeholder: "e.g. openai/gpt-4o", value: model,
              onInput: (e: Event) => setModel((e.target as HTMLInputElement).value),
              onKeyDown: (e: KeyboardEvent) => { if (e.key === "Enter") saveModelField(); },
            }),
            h("button", { key: "save-model", onClick: saveModelField }, "Save"),
          ]),
          h("datalist", { key: "dl", id: "provider-list" },
            providerIds.map((id) => h("option", { key: id, value: id + "/" })),
          ),
          h("p", { key: "hint", class: "setting-note" },
            'Use "provider/model" syntax. The model id may itself contain "/" (e.g. openrouter/openai/gpt-5).'),

          state.configured
            ? h("p", { key: "ready", class: "setting-note" }, "✓ Model and provider credential are ready.")
            : h("p", { key: "notready", class: "setting-note" }, [
                state.model
                  ? "Model selected. "
                  : "No model selected yet. ",
                "Add an API key in the ",
                h("button", { key: "goto-cred", class: "link-btn", onClick: onOpenCredentials }, "Credentials tab"),
                " if you haven't already.",
              ]),
        ],

    h("p", { key: "path", class: "setting-note" }, [
      "Project config path: ",
      h("code", { key: "c", class: "code-inline" }, state.projectConfigPath || "(uncreated)"),
    ]),
  ]);
}

// ─── Credentials tab（纯密钥管理；provider 定义只读，不能在此增删）────────

function CredentialsTab({ onOpenConfig }: { onOpenConfig: () => void }) {
  const { state, saved, error, setError, configError } = useConfigState();
  const [editing, setEditing] = useState<string | null>(null);
  const [keyDraft, setKeyDraft] = useState("");
  // "新增凭证"表单：允许给任意 provider id 填 key（不必先在列表里出现）。
  // 这只写 auth.json，不碰 jsonc——provider 定义可以以后再补，或由 catalog/环境变量匹配。
  const [adding, setAdding] = useState(false);
  const [newId, setNewId] = useState("");
  const [newKey, setNewKey] = useState("");

  const saveKey = (id: string) => {
    if (!keyDraft.trim()) {
      setError("Key cannot be empty.");
      return;
    }
    setError("");
    api.postMessage({ type: "set_credential", id, key: keyDraft.trim() });
  };

  const removeKey = (id: string) => {
    api.postMessage({ type: "unset_credential", id });
  };

  // id 必须与 provider id 同构（小写字母/数字/连字符），否则凭证查找链
  // （WARPCODE_API_KEY_<UPPERCASED_ID> / auth.json）永远匹配不上。
  const submitNewCredential = () => {
    const id = newId.trim().toLowerCase();
    if (!id) { setError("Provider id is required."); return; }
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      setError("Provider id may only contain lowercase letters, numbers, and hyphens.");
      return;
    }
    if (!newKey.trim()) { setError("Key cannot be empty."); return; }
    setError("");
    api.postMessage({ type: "set_credential", id, key: newKey.trim() });
    setAdding(false); setNewId(""); setNewKey("");
  };

  return h("div", { key: "body", class: "settings-body" }, [
    h("p", { key: "intro", class: "setting-note" },
      "API keys are stored separately from project config in ~/.warpcode/auth.json (permissions 0600). They never appear in warpcode.jsonc or git. Add providers in the Project config tab."),

    saved ? h("p", { key: "saved", class: "setting-saved" }, "✓ Saved — restarts on next message") : null,
    error ? h("p", { key: "err", class: "setting-error" }, error) : null,
    // 项目配置有错误（如 model 指向未定义 provider）：凭证读写本身不受影响，所以这里只做
    // 弱化的警告条 + 跳转入口，不冒充"保存 key 失败"（那是上面的 error）。
    configError
      ? h("div", { key: "config-warn", class: "config-warn-banner" }, [
          h("span", { key: "t" }, `Project config issue: ${configError} `),
          h("button", { key: "goto", class: "link-btn", onClick: onOpenConfig }, "Fix in Project config"),
        ])
      : null,

    ...state.providers.map((p) => {
      const isEditing = editing === p.id;
      return h("div", { key: p.id, class: "provider-row" }, [
        h("div", { key: "info", class: "provider-info" }, [
          h("div", { key: "name", class: "provider-name" }, [
            `${p.name} `,
            h("code", { key: "id", class: "code-inline" }, p.id),
            p.builtin ? h("span", { key: "b", class: "badge subtle" }, "builtin") : null,
            // orphan = 只存了 key、catalog/jsonc 里都没定义的 provider；提示用户去 Project config 定义，
            // 否则这条 key 不会被任何 model 引用命中。
            p.orphan ? h("span", { key: "o", class: "badge warn" }, "no provider") : null,
          ]),
          // keyless provider（本地 ollama 等）本就不需要 key，显示中性状态而非"✓ key set"。
          h("div", {
            key: "cred",
            class: p.keyless ? "cred-subtle" : p.hasCredential ? "cred-ok" : "cred-missing",
          }, p.keyless ? "no key needed (local)" : p.hasCredential ? "✓ key set" : "✗ no key"),
        ]),
        p.keyless
          ? null
          : isEditing
            ? h("div", { key: "edit", class: "provider-edit" }, [
                h("input", {
                  key: "input", class: "key-input", type: "password", placeholder: "paste API key", value: keyDraft,
                  onInput: (e: Event) => setKeyDraft((e.target as HTMLInputElement).value),
                  onKeyDown: (e: KeyboardEvent) => { if (e.key === "Enter") saveKey(p.id); },
                }),
                h("button", { key: "save", onClick: () => saveKey(p.id) }, "Save"),
                h("button", { key: "cancel", class: "secondary", onClick: () => { setEditing(null); setKeyDraft(""); } }, "Cancel"),
              ])
            : h("div", { key: "actions", class: "provider-actions" }, [
                h("button", {
                  key: "set", class: "secondary",
                  onClick: () => { setEditing(p.id); setKeyDraft(""); setError(""); },
                }, p.hasCredential ? "Replace" : "Add key"),
                p.hasCredential
                  ? h("button", { key: "del", class: "secondary", onClick: () => removeKey(p.id) }, "Remove")
                  : null,
              ]),
      ]);
    }),

    // 新增凭证：给某个 provider id 存 key。该 id 不必已在 Project config 里定义——
    // 可提前存 key，之后再定义 provider，或匹配 catalog/环境变量。只写 auth.json。
    adding
      ? h("div", { key: "add-cred", class: "add-provider" }, [
          h("label", { key: "l-id", class: "setting-label" }, "Provider id"),
          h("input", {
            key: "id", type: "text", class: "add-input", list: "cred-provider-list",
            placeholder: "e.g. openai or my-gateway", value: newId,
            onInput: (e: Event) => setNewId((e.target as HTMLInputElement).value),
          }),
          h("datalist", { key: "dl", id: "cred-provider-list" },
            state.providers.filter((p) => !p.keyless).map((p) => h("option", { key: p.id, value: p.id })),
          ),
          h("label", { key: "l-key", class: "setting-label" }, "API key"),
          h("input", {
            key: "key", type: "password", class: "add-input", placeholder: "paste API key", value: newKey,
            onInput: (e: Event) => setNewKey((e.target as HTMLInputElement).value),
            onKeyDown: (e: KeyboardEvent) => { if (e.key === "Enter") submitNewCredential(); },
          }),
          h("p", { key: "note", class: "setting-note" },
            "If the provider isn't defined yet, add it later in the Project config tab."),
          h("div", { key: "actions", class: "add-actions" }, [
            h("button", { key: "save", onClick: submitNewCredential }, "Save key"),
            h("button", { key: "cancel", class: "secondary", onClick: () => { setAdding(false); setNewId(""); setNewKey(""); setError(""); } }, "Cancel"),
          ]),
        ])
      : h("button", {
          key: "add-toggle", class: "secondary add-provider-btn",
          onClick: () => { setAdding(true); setNewId(""); setNewKey(""); setError(""); },
        }, "+ Add credential"),

    h("p", { key: "path1", class: "setting-note" }, [
      "Global config: ",
      h("code", { key: "c", class: "code-inline" }, state.globalConfigPath),
    ]),
  ]);
}

/**
 * Credentials tab（v1.1.1 配置页统一）：纯密钥管理。
 *
 * 从原 SettingsPage 迁入。key 存在 ~/.warpcode/auth.json（0600），永不进 warpcode.jsonc
 * 或 git。provider 定义只读（在 Providers tab 增删），这里只增删 api_key。
 * 孤儿凭证（只存了 key、catalog/jsonc 里都没定义该 provider）照常列出，供查看/删除，
 * 并提示去 Providers tab 补上定义。
 */
import { h } from "preact";
import { useState } from "preact/hooks";
import { vscode as getApi } from "../../lib/vscode.js";
import { SaveNotes, ScopeBadge, useConfigState } from "./shared.js";

const api = getApi();

export function CredentialsTab({ onOpenProviders }: { onOpenProviders: () => void }) {
  const { state, saved, error, setError, configError } = useConfigState();
  const [editing, setEditing] = useState<string | null>(null);
  const [keyDraft, setKeyDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const [newId, setNewId] = useState("");
  const [newKey, setNewKey] = useState("");

  const saveKey = (id: string) => {
    if (!keyDraft.trim()) { setError("Key cannot be empty."); return; }
    setError("");
    api.postMessage({ type: "set_credential", id, key: keyDraft.trim() });
  };

  const removeKey = (id: string) => {
    api.postMessage({ type: "unset_credential", id });
  };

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

  return h("div", { class: "settings-body" }, [
    h("p", { class: "setting-note" },
      "API keys are stored separately from project config in ~/.warpcode/auth.json (permissions 0600). They never appear in warpcode.jsonc or git. Add providers in the Providers tab."),

    h(SaveNotes, { saved, error }),
    // 项目配置有错误：凭证读写本身不受影响，做弱化警告条 + 跳转入口。
    configError
      ? h("div", { class: "config-warn-banner" }, [
          h("span", null, `Project config issue: ${configError} `),
          h("button", { class: "link-btn", onClick: onOpenProviders }, "Fix in Providers"),
        ])
      : null,

    ...state.providers.map((p) => {
      const isEditing = editing === p.id;
      return h("div", { key: p.id, class: "provider-row" }, [
        h("div", { class: "provider-info" }, [
          h("div", { class: "provider-name" }, [
            `${p.name} `,
            h("code", { class: "code-inline" }, p.id),
            // keyless 本地 provider（ollama）不需要 key，不显示来源徽标；其余显示来源/孤儿徽标。
            p.keyless ? null : h(ScopeBadge, { row: p }),
          ]),
          h("div", {
            class: p.keyless ? "cred-subtle" : p.hasCredential ? "cred-ok" : "cred-missing",
          }, p.keyless ? "no key needed (local)" : p.hasCredential ? "✓ key set" : "✗ no key"),
        ]),
        p.keyless
          ? null
          : isEditing
            ? h("div", { class: "provider-edit" }, [
                h("input", {
                  class: "key-input", type: "password", placeholder: "paste API key", value: keyDraft,
                  onInput: (e: Event) => setKeyDraft((e.target as HTMLInputElement).value),
                  onKeyDown: (e: KeyboardEvent) => { if (e.key === "Enter") saveKey(p.id); },
                }),
                h("button", { onClick: () => saveKey(p.id) }, "Save"),
                h("button", { class: "secondary", onClick: () => { setEditing(null); setKeyDraft(""); } }, "Cancel"),
              ])
            : h("div", { class: "provider-actions" }, [
                h("button", {
                  class: "secondary",
                  onClick: () => { setEditing(p.id); setKeyDraft(""); setError(""); },
                }, p.hasCredential ? "Replace" : "Add key"),
                p.hasCredential
                  ? h("button", { class: "secondary", onClick: () => removeKey(p.id) }, "Remove")
                  : null,
              ]),
      ]);
    }),

    adding
      ? h("div", { class: "add-provider" }, [
          h("label", { class: "setting-label" }, "Provider id"),
          h("input", {
            type: "text", class: "add-input", list: "cred-provider-list",
            placeholder: "e.g. openai or my-gateway", value: newId,
            onInput: (e: Event) => setNewId((e.target as HTMLInputElement).value),
          }),
          h("datalist", { id: "cred-provider-list" },
            state.providers.filter((p) => !p.keyless).map((p) => h("option", { key: p.id, value: p.id })),
          ),
          h("label", { class: "setting-label" }, "API key"),
          h("input", {
            type: "password", class: "add-input", placeholder: "paste API key", value: newKey,
            onInput: (e: Event) => setNewKey((e.target as HTMLInputElement).value),
            onKeyDown: (e: KeyboardEvent) => { if (e.key === "Enter") submitNewCredential(); },
          }),
          h("p", { class: "setting-note" },
            "If the provider isn't defined yet, add it later in the Providers tab."),
          h("div", { class: "add-actions" }, [
            h("button", { onClick: submitNewCredential }, "Save key"),
            h("button", { class: "secondary", onClick: () => { setAdding(false); setNewId(""); setNewKey(""); setError(""); } }, "Cancel"),
          ]),
        ])
      : h("button", {
          class: "secondary add-provider-btn",
          onClick: () => { setAdding(true); setNewId(""); setNewKey(""); setError(""); },
        }, "+ Add credential"),

    h("p", { class: "setting-note" }, [
      "Auth file: ",
      h("code", { class: "code-inline" }, state.globalConfigPath.replace(/warpcode\.jsonc$/, "auth.json")),
    ]),
  ]);
}
